import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotDeployments } from './deployments.ts'
import { DirectoryBots, DirectoryBotService } from './runtime.ts'
import { botConversationPolicies } from '../channels/bot-policies.ts'
import { BotInstanceStore } from '../channels/bot-store.ts'
import { channelInputFixture } from '../testing/channel-input.ts'
import { channelSessionId, type InboundMessage } from '../bus/events.ts'
import { Bus } from '../bus/bus.ts'
import { SessionManager } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { AgentTypesManager } from '../agent/types/manager.ts'
import { ContextBuilder } from '../agent/context/builder.ts'
import { EventService } from '../events/service.ts'
import { BackgroundTaskManager } from '../agent/background-task.ts'
import { HandoffManager } from '../sessions/handoff/manager.ts'
import { Tools } from '../tools/registry.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { AgentApp, type AgentOptions } from '../agent/app.ts'

for (const platform of ['qq', 'feishu'] as const)
for (const Store of [JsonlSessionStore, SqliteSessionStore]) test(`${platform} service admission, dormant silent history, restart dedup and running-turn isolation (${Store.name})`, { timeout: 15000 }, async () => {
  await withTempWorkspace(async workspace => {
    const projectId = 'p', bots = new BotInstanceStore({ projectId, path: join(workspace, 'bots.json') })
    const bot = bots.create(platform, 'support', platform === 'qq' ? { appId: 'test', secret: 'test', enabled: true } : { appId: 'test', appSecret: 'test', enabled: true })
    const inference = { model: 'chosen-model', temperature: 0.4, maxTokens: 321, thinking: { type: 'enabled' }, reasoningEffort: 'high' }
    const deployments = new BotDeployments({ projectId, directory: join(workspace, 'deployments'), runGit: async () => { throw new Error('No git') } })
    const directory = new DirectoryBots(deployments)
    const deploy = async (subscriptions?: unknown[]) => {
      const frozen = deployments.freeze({ 'BOT.md': '---\nid: support\nconfig: bot.json\nmode: service\nmodel: chosen-model\ntemperature: 0.4\nmaxTokens: 321\nthinking: {type: enabled}\nreasoningEffort: high\n---\nService-only prompt', 'bot.json': JSON.stringify({  tools: [],
        bindings: [{ platform, botInstanceId: bot.id, conversationId: 'group:one', tools: [], allowFrom: ['owner'] }], ...(subscriptions ? { subscriptions } : {}) }) })
      await deployments.deploy({ id: 'support', source: { folderId: 'fixture', directory: '' }, ...frozen, expectedRevision: deployments.read('support')?.deployment.revision })
    }
    const policy = new DirectoryBotService({ projectId, workspace,
      folders: { get: () => undefined, requireAvailable: async () => { throw new Error('No folders') }, acquireAccess: () => () => {} } }, directory)
    const bus = new Bus(), agents = new AgentTypesManager(workspace); await agents.load()
    const tools = new Tools(workspace)
    tools.register({ name: 'exec', description: 'private tool', parameters: { type: 'object', properties: {} }, execute: async () => { throw new Error('Must not escape') } })
    const context = new ContextBuilder(workspace); context.register({ name: 'private', getPromptSection: () => 'PRIVATE_CONTEXT' })
    const calls: Array<{ prompt: string; tools: string[]; inference: import('../agent/llm-config.ts').InferenceSettings }> = []
    let blocked: { started: ReturnType<typeof Promise.withResolvers<void>>; release: ReturnType<typeof Promise.withResolvers<void>> } | undefined
    const provider: LLMProvider = { name: 'fixture', listModels: () => [], chat: async (messages, definitions, options) => {
      calls.push({ prompt: JSON.stringify(messages), tools: definitions.map(tool => tool.function.name), inference: { model: options.model, temperature: options.temperature, maxTokens: options.maxTokens, thinking: options.thinking, reasoningEffort: options.reasoningEffort } });
      if (blocked) { blocked.started.resolve(); await blocked.release.promise }
      return { content: 'done', toolCalls: [] }
    } }
    const store = new Store(join(workspace, 'sessions'))
    const events = new EventService(workspace, bus, async () => { throw new Error('No event fanout') })
    const backgroundTasks = new BackgroundTaskManager(bus, events)
    const handoff = new HandoffManager(provider, 128000, { autoHandoff: false }, workspace, store)
    const makeSessions = () => new SessionManager({ projectId, workspace, store, bus, provider, tools, agentTypes: agents, context, handoffManager: handoff, events, backgroundTasks,
      conversationPolicies: botConversationPolicies(bots, policy, directory), getLlmRuntimeConfig: () => ({ model: 'default', temperature: 0, contextWindow: 128000 }) })
    let sessions = makeSessions()
    let commands = 0, outbound = 0, turns = 0
    bus.on('message.outbound', () => { outbound++ })
    bus.on('session.turn.started', () => { turns++ })
    const makeAgent = () => new AgentApp({ bus, sessions, agentTypes: agents,
      skills: { load: async () => {}, startWatching: () => {} } as unknown as AgentOptions['skills'],
      mcpManager: { ensureLoaded: async () => {} } as unknown as AgentOptions['mcpManager'],
      commandDispatcher: { dispatch: async () => { commands++; throw new Error('Silent command executed') } } as unknown as AgentOptions['commandDispatcher'],
      getLlmRuntimeConfig: () => ({ model: 'default', temperature: 0, contextWindow: 128000 }),
    })
    let agent = makeAgent()
    const makeInputs = () => {
      const routed = channelInputFixture({ projectId, sessions, bots, directory, receive: message => agent.receiveChannelMessage(message) })
      return { ...routed, receive: async (message: InboundMessage) => {
        const receipt = await sessions.recordPassiveChannel({version:1,projectId,connectionId:bot.id,platform,conversationId:message.chatId,kind:'group'},message,()=>{})
        if (receipt.disposition === 'filtered') return receipt
        // Trigger selection has already set silent. Still deliver through the BOT
        // handler: a passive transport receipt alone is not a model invocation.
        if (message.silent) await routed.policy(message, async () => {})
        return routed.receive(message)
      } }
    }
    let inputs = makeInputs()
    const address = { projectId, botInstanceId: bot.id, platform, conversationId: 'group:one' }
    const message: InboundMessage = { channelInputGuard:()=>{}, channelAddress: address, channel: platform, chatId: address.conversationId, isGroup: true, admin: false, senderId: 'owner', content: 'hello', messageId: 'native', platformMessageId: 'native', timestamp: new Date().toISOString() }
    try {
      await agent.start()
      let policies = 0
      const runPolicy = async () => { policies++; await inputs.receive(message) }
      await assert.rejects(inputs.policy(message, runPolicy), /subscription/)
      await deploy([])
      await assert.rejects(inputs.policy(message, runPolicy), /subscription/)
      await deploy()
      await assert.rejects(inputs.policy({ ...message, senderId: 'stranger' }, runPolicy), /not authorized/)
      assert.equal(policies, 0)
      await assert.rejects(inputs.receive({ ...message, messageId:'stranger', senderId: 'stranger', silent: true }), /not authorized/)
      await assert.rejects(inputs.receive({ ...message, messageId:'unbound', chatId: 'group:unbound', channelAddress: { ...address, conversationId: 'group:unbound' }, content: 'OTHER_GROUP_ONLY', silent: true }), /subscription/)
      assert.equal(sessions.listSessions().length, 2, 'Denied and unbound arrivals still have common receipt histories')
      await inputs.policy(message, async () => {
        assert.equal((await inputs.receive({ ...message, messageId: 'history', content: '/new historical context', silent: true })).delivery, 'silent')
        await inputs.receive({ ...message, messageId: 'history', content: '/new historical context', silent: true })
      })
      assert.equal(calls.length, 0)
      assert.equal(sessions.listSessions().length, 2, 'BOT binding does not create an execution conversation')
      const allRecords = async () => {
        const state = sessions.getSessionState(channelSessionId(address))!
        const records: Record<string,unknown>[] = []
        for (let segment = 0; segment <= state.segmentIndex; segment++) records.push(...await Array.fromAsync(store.readSessionLog(SessionManager.currentPhysicalId({...state,segmentIndex:segment}))))
        return records
      }
      const history = await allRecords()
      assert.equal(history.some(record => record.context_reset || record.channel_input_admitted), false,
        'plain background appends a receipt without rotating or entering an execution context')
      const beforeRestart = history.filter(record => record.channel_input_id === 'history').length
      assert.match(JSON.stringify(history), /historical context/)
      assert.equal(sessions.listActiveSessions().length, 0)
      await sessions.stop()
      sessions = makeSessions(); agent = makeAgent(); await agent.start(); inputs = makeInputs()
      await inputs.receive({ ...message, messageId: 'history', content: '/new historical context', silent: true })
      assert.equal(calls.length, 0)
      const afterRestart = (await allRecords()).filter(record => record.channel_input_id === 'history').length
      const visible = (await sessions.getHistory(channelSessionId(address))).messages
      assert.equal(sessions.listActiveSessions().length, 0)
      assert.equal(commands, 0)
      assert.equal(outbound, 0)
      assert.equal(turns, 0)
      const finished = Promise.withResolvers<void>()
      bus.on('session.turn.finished', fact => { if (fact.inputId === message.messageId) finished.resolve() })
      await inputs.policy(message, runPolicy); await finished.promise
      assert.equal(policies, 1)
      assert.equal(calls.length, 1)
      assert.deepEqual(calls[0]?.inference, inference)
      assert.deepEqual(calls[0]?.tools, [])
      assert.match(calls[0]!.prompt, /Service-only prompt/)
      const firstPrompt = calls[0]!.prompt
      assert.doesNotMatch(firstPrompt, /OTHER_GROUP_ONLY/, 'another conversation is not part of the current group history')
      assert.doesNotMatch(JSON.stringify(visible), /OTHER_GROUP_ONLY/)
      assert.doesNotMatch(calls[0]!.prompt, /PRIVATE_CONTEXT/)
      assert.ok(sessions.getSessionState(channelSessionId(address)))
      blocked = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
      await inputs.receive({ ...message, messageId: 'active', content: 'active request' })
      await blocked.started.promise
      const activeId = channelSessionId(address)
      let extraTurns = 0
      bus.on('session.turn.started', fact => { if (fact.inputId === 'during') extraTurns++ })
      const archived = inputs.receive({ ...message, messageId: 'during', content: '/cancel passive context', silent: true })
      // Archive waits behind the active turn; it neither aborts nor steers it.
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(calls.length, 2)
      assert.equal(sessions.getSessionState(activeId)?.executionStatus, 'running')
      blocked.release.resolve(); await archived; blocked = undefined
      assert.equal(extraTurns, 0)
      assert.equal(commands, 0)
      assert.equal(calls.length, 2)
      assert.match(JSON.stringify(await allRecords()), /passive context/)
      await deploy([])
      await assert.rejects(inputs.policy({ ...message, messageId: 'revoked' }, runPolicy), /subscription/)
      assert.equal(policies, 1)
      assert.equal(calls.length, 2)
      // Run after the no-command, revocation and in-flight checks so a context
      // regression cannot hide failures of those independent boundaries.
      const copies = (text: string) => text.match(/\/new historical context/g)?.length ?? 0
      assert.deepEqual({ beforeRestart, afterRestart, history: copies(JSON.stringify(visible)), context: copies(firstPrompt) },
        { beforeRestart: 1, afterRestart: 1, history: 1, context: 1 },
        'one logical silent message in the inbox and the next triggered turn, even across restart')
    } finally {
      blocked?.release.resolve()
      await sessions.stop(); await agents.stopWatching(); await handoff.stop(); await backgroundTasks.stop(); await events.stop(); bus.stopAll()
      if (store instanceof SqliteSessionStore) store.close()
    }
  })
})
