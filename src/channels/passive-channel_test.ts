import { validateServiceAssignments } from '../bots/assignment-validation.ts'
import { parseBot } from '../bots/sdk.ts'
import { assignChannelSource } from '../bots/channel-assignment.ts'
import { publishBotChange } from '../bots/publication.ts'
import { WriteTool } from '../tools/filesystem.ts'
import { isLearningSourceEligible } from '../agent/learning/source-eligibility.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotDeployments } from '../bots/deployments.ts'
import { DirectoryBots, DirectoryBotService } from '../bots/runtime.ts'
import { botPackageTool } from '../bots/management.ts'
import { botConversationPolicies } from './bot-policies.ts'
import { BotInstanceStore } from './bot-store.ts'
import { channelInputFixture } from '../testing/channel-input.ts'
import { channelSessionId } from '../bus/events.ts'
import { passiveChannelId, parseChannelSource, passiveAttachmentReferences } from './passive-contract.ts'
import { ChannelManager } from './manager.ts'
import { QQChannel } from './qq.ts'
import { ChannelMessageStream } from './message-stream.ts'
import { Bus } from '../bus/bus.ts'
import { SessionManager } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { AgentTypesManager } from '../agent/types/manager.ts'
import { ContextBuilder } from '../agent/context/builder.ts'
import { IdentityManager } from '../agent/identity.ts'
import { EventService } from '../events/service.ts'
import { BackgroundTaskManager } from '../agent/background-task.ts'
import { HandoffManager } from '../sessions/handoff/manager.ts'
import { Tools, SessionTools } from '../tools/registry.ts'
import { AskTool } from '../tools/ask.ts'
import { ConfigSchema } from '../config/schema.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { AgentApp, type AgentOptions } from '../agent/app.ts'

async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(() => timeout.reject(new Error(`Timed out waiting for ${label}`)), 5000)
  try { return await Promise.race([operation, timeout.promise]) }
  finally { clearTimeout(timer) }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) for (const migrated of [false, true]) test(`real QQ ingress: group receipts survive BOT reassignment as context, never replayed turns (${Store.name}, migrated=${migrated})`, async t => {
  await withTempWorkspace(async workspace => {
    const projectId = 'p', bus = new Bus(), bots = new BotInstanceStore({ projectId, path: join(workspace, 'connections.json') })
    const connection = bots.create('qq', 'Shared QQ', { appId: 'synthetic', secret: 'synthetic', enabled: true })
    const stream = new ChannelMessageStream(workspace, projectId)
    const deployments = new BotDeployments({ projectId, directory: join(workspace, 'deployments'), runGit: async () => { throw new Error('No git') } }), directory = new DirectoryBots(deployments)
    const sourcePath = join(workspace, 'source'); mkdirSync(sourcePath)
    writeFileSync(join(sourcePath, 'BOT.md'), '---\nid: support\nconfig: bot.json\nmode: service\n---\nSupport only')
    writeFileSync(join(sourcePath, 'bot.json'), JSON.stringify({ tools: [], bindings: [], subscriptions: [] }))
    const service = new DirectoryBotService({ projectId, workspace, folders: { get: () => undefined, requireAvailable: async () => { throw new Error('unused') }, acquireAccess: () => () => {} } }, directory)
    const agents = new AgentTypesManager(workspace); await agents.load()
    const tools = new Tools(workspace), context = new ContextBuilder(workspace), prompts: string[] = []
    let block: ReturnType<typeof Promise.withResolvers<void>> | undefined, started: ReturnType<typeof Promise.withResolvers<void>> | undefined
    const provider: LLMProvider = { name: 'fixture', listModels: () => [], chat: async messages => { prompts.push(JSON.stringify(messages)); started?.resolve(); await block?.promise; return { content: 'new input reply', toolCalls: [] } } }
    const store = new Store(join(workspace, 'sessions')), events = new EventService(workspace, bus, async () => { throw new Error('No fanout') }), backgroundTasks = new BackgroundTaskManager(bus, events)
    const handoff = new HandoffManager(provider, 128000, { autoHandoff: false }, workspace, store)
    const legacyId = `bot:${[projectId, connection.id, 'qq', 'group:one'].map(encodeURIComponent).join(':')}`
    const makeSessions = () => new SessionManager({ sessionIdentityAliases: { [legacyId]: passiveChannelId({projectId,connectionId:connection.id,platform:'qq',conversationId:'group:one'}) }, projectId, workspace, store, bus, provider, tools, agentTypes: agents, context, identity: new IdentityManager(workspace), handoffManager: handoff, events, backgroundTasks,
      conversationPolicies: botConversationPolicies(bots, service, directory), getLlmRuntimeConfig: () => ({ model: 'fixture', temperature: 0, contextWindow: 128000 }) })
    let sessions = makeSessions(), commands = 0, replies = 0, outbound = 0
    bus.on('message.outbound', message => { if (!message.inferenceError && message.content.trim()) outbound++ })
    const makeAgent = () => new AgentApp({ bus, sessions, agentTypes: agents, skills: { load: async () => {}, startWatching: () => {} } as unknown as AgentOptions['skills'], mcpManager: { ensureLoaded: async () => {} } as unknown as AgentOptions['mcpManager'], commandDispatcher: { dispatch: async () => { commands++; throw new Error('No passive commands') } } as unknown as AgentOptions['commandDispatcher'], getLlmRuntimeConfig: () => ({ model: 'fixture', temperature: 0, contextWindow: 128000 }) })
    let agent = makeAgent(), manager: ChannelManager | undefined
    const connect = async () => {
      const inputs = channelInputFixture({ projectId, sessions, bots, directory, receive: message => agent.receiveChannelMessage(message) })
      manager = new ChannelManager(ConfigSchema.parse({ agent: { workspace } }), bus, sessions, inputs.receive, { projectId, instanceStore: bots, messageStream: stream, serviceAssigned: directory.serviceAssigned, serviceGeneration: address => { const policy = directory.resolve(address); return policy?.binding.enabled ? policy.generation ?? policy.revision : undefined }, routeInputPolicy: inputs.policy })
      await manager.init()
      const adapter = manager['channels'].get(connection.id); assert.ok(adapter instanceof QQChannel)
      t.mock.method(adapter, 'onMessage', async () => { replies++ })
      t.mock.method(adapter as never, 'downloadAttachments' as never, (async (_data: unknown, _chatId: string, content: string) => ({ content })) as never)
      return (id: string, content: string, group = 'one', mentioned = false, sender = 'owner') => adapter['handleDispatch'](mentioned ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE', { id, group_openid: group, group_name: 'Support group', author: { member_openid: sender, username: 'Sender' }, content, attachments: [{ url: 'https://cdn.invalid/file?secret=signed', content_type: 'image/png', size: 12 }] })
    }
    const inboxId = passiveChannelId({ projectId, connectionId: connection.id, platform: 'qq', conversationId: 'group:one' })
    let asks = 0
    const ask = new AskTool({ get: () => null, ask: async () => { asks++; throw new Error('Reload should not ask for approval') } })
    const sessionTools = new SessionTools(tools, workspace); sessionTools.setExecutionScope('session', []); sessionTools.register(ask)
    const owner = { projectId, sessionId: 'web:owner', physicalSessionId: 'owner-physical', channel: 'web', senderId: 'owner', inputSource: 'user', admin: true, tools: sessionTools, signal: new AbortController().signal } as ExecutionContext
    const packageTool = botPackageTool({ projectId, deployments, folders: { acquireAccess: () => () => {}, requireAvailable: async () => ({ id: 'folder', name: 'Source', path: sourcePath, createdAt: new Date().toISOString() }), list: () => [] }, canAuthor: id => id === 'web:owner', pending: new Map(), changed: () => {}, validate: async files => { const candidate = parseBot(files); await validateServiceAssignments(projectId, bots, candidate, directory.definitions().filter(item => item.bot.id !== candidate.id).map(item => item.bot), async () => { throw new Error('No folder read grants') }) }, publish: async (_id, run) => publishBotChange(sessions, service, id => id === channelSessionId({ projectId, botInstanceId: connection.id, platform: 'qq', conversationId: 'group:one' }), false, run), channelSource: id => {
      const state = sessions.getSessionState(id)
      if (!state || state.projectId !== projectId) throw new Error('Channel source is not in this Project')
      return parseChannelSource(state.channelSource, id, projectId)!
    } })
    const inspect = async () => JSON.parse(await packageTool.execute({ action: 'source', folderId: 'folder', channelSessionId: inboxId }, owner) as string)
    const writer = new WriteTool(sourcePath, true), configPath = join(sourcePath, 'bot.json')
    const reload = async (summary: string) => {
      const result = JSON.parse(await bounded(packageTool.execute({ action: 'reload', folderId: 'folder', summary }, owner), summary) as string)
      assert.equal(result.status, 'deployed')
    }
    const assign = async (enabled: boolean) => {
      const { channelSource } = await inspect()
      const config = readFileSync(configPath, 'utf8')
      const next = assignChannelSource({ 'BOT.md': readFileSync(join(sourcePath, 'BOT.md'), 'utf8'), 'bot.json': config }, channelSource, { enabled, trigger: 'mention', allowFrom: ['owner'], tools: [] })
      await writer.execute({ path: next.configPath, match: config, content: next.content }, owner)
      assert.equal(readFileSync(configPath, 'utf8'), next.content)
      await reload('Update the referenced Support inbox assignment')
    }
    const raceArchive = async (inputId: string, receive: () => Promise<void>, change: () => Promise<void>, expectedError?: RegExp) => {
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      const append = store.appendMessages.bind(store)
      const mock = t.mock.method(store, 'appendMessages', async (id: string, entries: import('../sessions/session-store.ts').StoredMessage[]) => {
        if (entries.some(entry => entry.channel_input_id === inputId)) { entered.resolve(); await release.promise }
        await append(id, entries)
      })
      const pending = Promise.resolve().then(receive)
      try {
        const blocked = await bounded(Promise.race([entered.promise.then(() => true), pending.then(() => false)]), inputId)
        assert.ok(blocked, `${inputId} completed without blocking`)
        await bounded(change(), `${inputId} publication`)
        release.resolve()
        if (expectedError) await assert.rejects(bounded(pending, inputId), expectedError)
        else await bounded(pending, inputId)
      } finally {
        release.resolve()
        mock.mock.restore()
        await bounded(Promise.allSettled([pending]), `${inputId} drain`)
      }
    }
    try {
      if (migrated) {
        await store.init()
        const initial = {sessionId:inboxId,projectId,ownershipVersion:2 as const,physicalIdVersion:2 as const,segmentIndex:0,channelIdentityMigration:1 as const}
        await store.saveState(inboxId,initial)
        await store.createSessionLog(SessionManager.currentPhysicalId(initial),[{sessionId:inboxId,channel_identity_migration:1}])
      }
      await agent.start(); let send = await connect()
      await Promise.all([send('old', '/cancel OLD_PASSIVE'), send('old', '/cancel OLD_PASSIVE')])
      assert.equal(prompts.length, 0); assert.equal(commands, 0); assert.equal(replies, 0); assert.equal(sessions.listActiveSessions().length, 0)
      const state = sessions.getSessionState(inboxId)!; assert.equal(state.channelSource?.conversationId, 'group:one')
      assert.equal(sessions.isManagedConversation(inboxId), true)
      assert.equal(isLearningSourceEligible(state, () => null), false, 'Passive messages cannot start automatic learning inference')
      assert.equal((await sessions.getHistory(inboxId)).total, 1, 'Owner Web can inspect the real stored history')
      assert.equal((await sessions.getHistory(legacyId)).total, 1, 'Old external history references resolve to the canonical session')
      assert.equal(sessions.getSessionState(legacyId)?.sessionId, inboxId)
      const physical = SessionManager.currentPhysicalId(state)
      const before = await Array.fromAsync(store.readSessionLog(physical)); assert.equal(before.filter(row => row.channel_input_id === 'old').length, 1)
      assert.match(JSON.stringify(before), /cdn.invalid/); assert.doesNotMatch(JSON.stringify(before), /signed|image_url/)
      await assert.rejects(() => sessions.deliver(inboxId, { id: 'attack', timestamp: new Date().toISOString(), kind: 'message', policy: 'interactive', content: 'run', source: { kind: 'user', sender: { channel: 'web', chatId: inboxId, messageId: 'attack', senderId: 'owner' } } }), /read-only/)
      assert.equal(stream.snapshot().events.filter(row => row.kind === 'created' && row.message === 'old').length, 1, 'Duplicate transport arrivals produce one common receipt')
      await send('denied-before-binding', 'RECORD_WITHOUT_PROCESSING', 'one', true, 'stranger')
      assert.match(JSON.stringify(await Array.fromAsync(store.readSessionLog(physical))), /RECORD_WITHOUT_PROCESSING/)
      assert.equal(prompts.length, 0)
      const resolvePolicy = directory.resolve
      directory.resolve = () => { throw new Error('Synthetic corrupt BOT policy store') }
      try { await send('broken-bot-store', 'COMMON_RECEIPT_WITH_BROKEN_BOT', 'one', true) }
      finally { directory.resolve = resolvePolicy }
      assert.match(JSON.stringify(await Array.fromAsync(store.readSessionLog(physical))), /COMMON_RECEIPT_WITH_BROKEN_BOT/)
      assert.equal(prompts.length, 0, 'BOT policy failure cannot suppress recording or grant execution')
      const inspected = await inspect(); assert.equal(inspected.channelSource.connectionId, connection.id)
      await send('still-unassigned', 'NO_BOT_LINK'); assert.equal(prompts.length, 0)
      await raceArchive('assignment-race', () => send('assignment-race', 'ARRIVED_BEFORE_ASSIGNMENT', 'one', true), () => assign(true))
      assert.equal(asks, 0); assert.equal(prompts.length, 0)
      await assert.rejects(send('denied-after-binding', 'RECORD_DENIED_AFTER_BINDING', 'one', true, 'stranger'), /sender is not authorized|outside BOT/)
      assert.equal(SessionManager.currentPhysicalId(sessions.getSessionState(inboxId)!), physical, 'BOT binding does not change inbox identity or move history')
      assert.match(JSON.stringify(await Array.fromAsync(store.readSessionLog(physical))), /RECORD_DENIED_AFTER_BINDING/)
      assert.equal(prompts.length, 0)
      await send('unmentioned', 'NEW_UNMENTIONED'); assert.equal(prompts.length, 0)
      const finished = Promise.withResolvers<void>(); bus.on('session.turn.finished', fact => { if (fact.inputId === 'new') finished.resolve() })
      await send('new', 'NEW_TRIGGER', 'one', true); await bounded(finished.promise, 'finished')
      assert.equal(channelSessionId({ projectId, botInstanceId: connection.id, platform: 'qq', conversationId: 'group:one' }), inboxId)
      assert.equal(Object.keys(await store.listAllStates()).filter(id => id.startsWith('bot:')).length, 0)
      assert.equal((await sessions.getHistory(inboxId)).messages.filter(message => JSON.stringify(message.content).includes('NEW_TRIGGER')).length, 1, 'One displayed receipt for an admitted platform input')
      assert.equal(prompts.length, 1)
      const expected = ['OLD_PASSIVE', 'RECORD_WITHOUT_PROCESSING', 'COMMON_RECEIPT_WITH_BROKEN_BOT', 'NO_BOT_LINK',
        'ARRIVED_BEFORE_ASSIGNMENT', 'RECORD_DENIED_AFTER_BINDING', 'NEW_UNMENTIONED', 'NEW_TRIGGER']
      const checkContext = (index: number) => {
        const pattern = new RegExp([...expected, 'OTHER_GROUP'].join('|'), 'g')
        assert.deepEqual(prompts[index]!.match(pattern), expected, 'same group, in arrival order, each exactly once')
        assert.doesNotMatch(prompts[index]!, /secret=signed/)
        assert.equal(commands, 0)
      }
      checkContext(0)
      assert.equal(prompts[0]!.match(/context-only/g)?.length, expected.length - 1)
      await send('other', 'OTHER_GROUP', 'two', true); assert.equal(prompts.length, 1)
      // Stop transport and session manager, then recover the same durable inbox and dedup set.
      await manager!.stopAll(); await sessions.stop(); sessions = makeSessions(); agent = makeAgent(); await agent.start(); send = await connect()
      await send('old', '/cancel OLD_PASSIVE'); assert.equal((await Array.fromAsync(store.readSessionLog(physical))).filter(row => row.channel_input_id === 'old').length, 1)
      assert.equal(sessions.getSessionState(inboxId)?.channelSource?.kind, 'group')
      const resumed = Promise.withResolvers<void>(); bus.on('session.turn.finished', fact => { if (fact.inputId === 'resumed') resumed.resolve() })
      await send('resumed', 'AFTER_RESTART', 'one', true); await bounded(resumed.promise, 'resumed')
      assert.equal(prompts.length, 2)
      expected.push('AFTER_RESTART'); checkContext(1)
      await send('hot', 'HOT_CONTEXT')
      await assert.rejects(send('hot-denied', 'HOT_DENIED', 'one', true, 'stranger'), /sender is not authorized|outside BOT/)
      assert.equal(prompts.length, 2)
      // Revocation during inference suppresses output; incoming archive remains independent.
      block = Promise.withResolvers<void>(); started = Promise.withResolvers<void>()
      const completed = Promise.withResolvers<void>(); bus.on('session.turn.finished', fact => { if (fact.inputId === 'inflight') completed.resolve() })
      await bounded(send('inflight', 'INFLIGHT', 'one', true), 'in-flight dispatch'); await bounded(started.promise, 'started')
      expected.push('HOT_CONTEXT', 'HOT_DENIED', 'INFLIGHT'); checkContext(2)
      const beforeRevokeOutput = outbound
      // Unassign through the same source edit and reload path; receipt continues, inference does not.
      await bounded(assign(false), 'in-flight revocation')
      block.resolve(); block = undefined; await bounded(completed.promise, 'completed')
      assert.equal(outbound, beforeRevokeOutput, 'Revoked in-flight inference cannot emit a reply')
      await send('after-unassign', 'AFTER_UNASSIGN', 'one', true)
      assert.equal(prompts.length, 3)
      assert.match(JSON.stringify((await sessions.getHistory(inboxId)).messages), /AFTER_UNASSIGN/)
      const executionId = channelSessionId({ projectId, botInstanceId: connection.id, platform: 'qq', conversationId: 'group:one' })
      const oldGeneration = sessions.getSessionState(executionId)!.serviceGeneration
      await assign(true)
      const reenabled = Promise.withResolvers<void>(); bus.on('session.turn.finished', fact => { if (fact.inputId === 'reenabled') reenabled.resolve() })
      await send('reenabled', 'REENABLED_ONLY', 'one', true); await bounded(reenabled.promise, 'reenabled')
      assert.equal(prompts.length, 4)
      expected.push('AFTER_UNASSIGN', 'REENABLED_ONLY'); checkContext(3)
      assert.doesNotMatch(prompts[3]!, /new input reply/, 'old execution output must not cross a generation')
      assert.notEqual(sessions.getSessionState(executionId)!.serviceGeneration, oldGeneration)
      await raceArchive('transfer-race', () => send('transfer-race', 'ARRIVED_UNDER_A', 'one', true), async () => {
        // Transfer ownership: remove A's binding with reload, then assign B from the same trusted inbox.
        await writer.execute({ path: 'bot.json', match: readFileSync(configPath, 'utf8'), content: JSON.stringify({ tools: [], bindings: [], subscriptions: [] }) }, owner)
        await reload('Remove A binding before transferring ownership')
        await writer.execute({ path: 'BOT.md', match: 'id: support', content: 'id: beta' }, owner)
        await assign(true)
      }, /assignment changed/)
      assert.equal(prompts.length, 4)
      const transferred = Promise.withResolvers<void>(); bus.on('session.turn.finished', fact => { if (fact.inputId === 'beta') transferred.resolve() })
      await send('beta', 'BETA_ONLY', 'one', true); await bounded(transferred.promise, 'transferred')
      assert.match(JSON.stringify((await sessions.getHistory(inboxId)).messages), /OLD_PASSIVE/, 'Receipt history survives model context epochs')
      assert.equal(prompts.length, 5)
      expected.push('ARRIVED_UNDER_A', 'BETA_ONLY'); checkContext(4)
      assert.doesNotMatch(prompts[4]!, /new input reply|bot_support_/, 'only public inbound messages cross a BOT change')
      await assert.rejects(() => packageTool.execute({ action: 'source', folderId: 'folder', channelSessionId: inboxId }, { ...owner, projectId: 'foreign' }), /Bot management requires an owning Project Web execution\./)
      await assert.rejects(() => packageTool.execute({ action: 'source', folderId: 'folder', channelSessionId: inboxId }, { ...owner, channel: 'qq' }), /Bot management requires an owning Project Web execution\./)
      await assert.rejects(() => packageTool.execute({ action: 'source', folderId: 'folder', channelSessionId: inboxId }, { ...owner, sessionId: 'web:other' }), /Use an owning Web execution in this Project/)
      await assert.rejects(() => packageTool.execute({ action: 'source', folderId: 'folder', channelSessionId: 'channel-inbox:foreign:fake:qq:group%3Aone' }, owner), /not in this Project/)
    } finally { block?.resolve(); await manager?.stopAll(); await sessions.stop(); await agents.stopWatching(); await handoff.stop(); await backgroundTasks.stop(); await events.stop(); bus.stopAll(); if (store instanceof SqliteSessionStore) store.close() }
  })
})

test('attachment references retain platform identifiers, not signed URLs, credentials, local paths or content', () => {
  assert.deepEqual(passiveAttachmentReferences([{ url: 'https://cdn.invalid/a?token=secret#fragment', size: 1 }, { url: 'file:///private/secret' }, { url: 'https://user:pass@cdn.invalid/a' }, { file_key: 'platform-key', url: 'https://cdn.invalid/key?secret=hidden' }]), [{ id: 'attachment:0', reference: 'https://cdn.invalid', size: 1 }, { id: 'platform-key' }])
})
