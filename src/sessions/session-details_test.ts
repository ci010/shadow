import { BotDeployments } from '../bots/deployments.ts'
import { DirectoryBots, DirectoryBotService } from '../bots/runtime.ts'
import { botConversationPolicies } from '../channels/bot-policies.ts'
import { BotInstanceStore } from '../channels/bot-store.ts'
import { channelSessionId } from '../bus/events.ts'
import { createSelfSessionHandler } from '../vfs/session.ts'
import assert, { deepEqual, equal } from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { readdir } from 'node:fs/promises'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { WebChannel } from '../channels/web.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { newPhysicalSessionId, sessionWorkspacePath } from '../utils/paths.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionStore } from './session-store.ts'
import { sessionsApiPlugin } from './routes.ts'
import { readConversationSnapshot } from './conversation-snapshot.ts'
import { localFolderWorkdirRef } from './locality.ts'
import { TopicService } from './topics.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { Tools, SessionTools } from '../tools/registry.ts'
import type { LLMProvider } from '../providers/provider.ts'
import type { NodeInventoryResponse } from '../cluster/node-inventory.ts'
import type { WorkdirState } from './locality.ts'

function makeManager(workspace: string, store: SessionStore, overrides: Partial<SessionManagerDeps> = {}) {
  return new SessionManager({
    workspace, store, bus: new Bus(),
    backgroundTasks: { detachSessionOutput: async () => {}, listTasks: () => [] },
    agentTypes: { resolve: () => ({ name: 'general' }) },
    getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 999, temperature: 0 }),
    getKnownContextWindow: (model: string) => model === 'fixture' ? 8000 : null,
    workdirLookup: (ref: { workdirId: string }) => ref.workdirId === 'offline'
      ? { node: 'offline' }
      : { node: 'online', workdir: { online: true, path: join(workspace, 'folder') } },
    ...overrides,
  } as unknown as SessionManagerDeps)
}

const usage = { promptTokens: 120, completionTokens: 30, totalTokens: 150 }
const earlier = { promptTokens: 40, completionTokens: 10, totalTokens: 50 }
const invalidConfigs = [
  null, [], false, 1, 'enabled',
  { model: '' }, { model: 12 }, { model: {} }, { extra: true }, { thinking: [] },
  { thinking: 'enabled' }, { thinking: {} }, { thinking: { type: 'auto' } },
  { thinking: { type: 'enabled', budget: 3 } },
  { reasoningEffort: 'unsupported' }, { reasoningEffort: false },
  { thinking: { type: 'enabled' }, reasoningEffort: 'invalid' },
]

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: recent snapshots share a single segment scan; logical history never lists the Project`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store)
      const sessionId = 'web:chat-recent', id = newPhysicalSessionId(sessionId, 0, 2)
      const receipt = { id: 'a', command: '/help', output: 'old', timestamp: new Date().toISOString(), failed: false }
      try {
        await store.saveState(sessionId, { sessionId, segmentIndex: 0, physicalIdVersion: 2, mode: 'session', topic: 'Recent', executionStatus: 'completed' })
        await store.createSessionLog(id, [
          { event: 'command_result', receipt },
          { type: 'model_usage', sessionId, id: 'tracked', usage: earlier },
          ...Array.from({ length: 150 }, (_, i) => ({ role: 'user', content: String(i) })),
          { role: 'assistant', content: 'Current', usage, provider_state: 'private' },
          { type: 'model_usage', sessionId, id: 'tracked', usage },
          { event: 'command_result', receipt: { ...receipt, output: 'new' } },
        ])
        await sessions.start()
        const reads = t.mock.method(store, 'readSessionLog')
        const result = await readConversationSnapshot(sessions, sessionId)
        assert.ok(result.data && 'chat' in result.data)
        equal(reads.mock.callCount(), 1)
        equal(result.data.chat.historyStart, 31)
        equal(result.data.chat.history.length, 120)
        deepEqual(result.data.chat.commandResults, [{ ...receipt, output: 'new' }])
        deepEqual(result.data.details.usage, earlier)
        equal(result.data.details.context.usedTokens, usage.promptTokens)
        assert.ok(!JSON.stringify(result.data).includes('private'))
        await store.appendRawEvents(id, [{ event: 'command_result', receipt: { ...receipt, id: 'b' } }])
        t.mock.method(sessions, 'listHistoryStates', async () => assert.fail('single history listed all sessions'))
        const app = new Hono(); sessionsApiPlugin(sessions)(app)
        const response = await app.request(`/api/sessions/${sessionId}?shallow=true&historyWindow=recent&historyFrom=5&historyPhysicalId=${id}`)
        equal(response.status, 200)
        const data = await response.json()
        equal(data.historyStart, 5)
        equal(data.commandResults.length, 2)
        equal(reads.mock.callCount(), 2, 'new request reads its own fresh data exactly once')
        await store.appendRawEvents(id, [{ event: 'command_result', receipt: null }])
        await assert.rejects(readConversationSnapshot(sessions, sessionId), /Invalid persisted command receipt/)
        equal((await sessions.getHistory(sessionId)).total, 151, 'model history ignores display-only receipts')
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: opening a conversation never scans prior segments or delegates for totals`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store)
      const id = 'web:chat-owner'
      const child = 'child'
      const current = newPhysicalSessionId(id, 1, 2)
      const childLog = newPhysicalSessionId(child, 0, 2)
      const billed = (sessionId: string, key: string) => ({ type: 'model_usage', sessionId, id: key, usage })
      try {
        await store.saveState(id, { sessionId: id, segmentIndex: 1, physicalIdVersion: 2, mode: 'session', topic: 'Owner', executionStatus: 'completed' })
        await store.saveState(child, { sessionId: child, segmentIndex: 0, physicalIdVersion: 2, mode: 'task', parentSessionId: id, executionStatus: 'completed' })
        await store.createSessionLog(newPhysicalSessionId(id, 0, 2), [billed(id, 'previous')])
        await store.createSessionLog(current, [billed(id, 'current'), { role: 'assistant', content: 'Answer', usage: earlier }])
        await store.createSessionLog(childLog, [billed(child, 'nested')])
        await sessions.start()
        const reads = t.mock.method(store, 'readSessionLog')
        const snap = await readConversationSnapshot(sessions, id)
        assert.ok(snap.data && 'chat' in snap.data)
        equal(snap.data.details.usageDeferred, true)
        equal(snap.data.details.usage, null)
        equal(snap.data.details.context.usedTokens, earlier.promptTokens)
        deepEqual(reads.mock.calls.map(c => c.arguments[0]), [current])
        const app = new Hono(); sessionsApiPlugin(sessions)(app)
        const push = await (await app.request(`/api/sessions/${id}/details?view=heading`)).json()
        equal(push.usageDeferred, true)
        equal(push.usage, null)
        equal(reads.mock.callCount(), 1)
        const full = await sessions.getSessionDetails(id)
        equal(full?.usage?.totalTokens, 3 * usage.totalTokens)
        deepEqual(full?.subagentUsage, usage)
        equal(reads.mock.callCount(), 4)
        deepEqual(await sessions.getSessionDetails(id), full)
        equal(reads.mock.callCount(), 4, 'stable segments are reused')
        await store.appendRawEvents(childLog, [billed(child, 'more')])
        equal((await sessions.getSessionDetails(id))?.usage?.totalTokens, 4 * usage.totalTokens)
        deepEqual(reads.mock.calls.slice(4).map(c => c.arguments[0]), [childLog])
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: summary reads one fresh BOT index without building execution policies`, async t => {
    await withTempWorkspace(async workspace => {
      const projectId = 'p'
      const bots = new BotInstanceStore({ projectId, path: join(workspace, 'connections.json') })
      const bot = bots.create('qq', 'Fixture', { appId: 'fixture', secret: 'fixture', enabled: true })
      const address = { projectId, botInstanceId: bot.id, platform: 'qq', conversationId: 'group:one' }
      const id = channelSessionId(address), unbound = channelSessionId({ ...address, conversationId: 'group:two' })
      const deployments = new BotDeployments({ projectId, directory: join(workspace, 'deployments'), runGit: async () => { throw new Error('No git') } })
      const directory = new DirectoryBots(deployments)
      const frozen = deployments.freeze({
        'BOT.md': '---\nid: support\nconfig: bot.json\nmode: service\nmodel: chosen\nreasoningEffort: high\n---\nService prompt',
        'bot.json': JSON.stringify({ tools: [], bindings: [{ platform: 'qq', botInstanceId: bot.id, conversationId: address.conversationId, tools: [] }] }),
      })
      await deployments.deploy({ id: 'support', source: { folderId: 'fixture', directory: '' }, ...frozen })
      const service = new DirectoryBotService({ projectId, workspace, folders: {} as never }, directory)
      const policies = botConversationPolicies(bots, service, directory)
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store, { projectId, conversationPolicies: policies })
      try {
        for (const sessionId of [id, unbound]) await store.saveState(sessionId, {
          sessionId, topic: 'Inbox', projectId, mode: 'session', segmentIndex: 0, channelIdentityMigration: 1,
        })
        await sessions.start()
        const app = new Hono(); sessionsApiPlugin(sessions)(app)
        const scans = t.mock.method(directory, 'definitions')
        const resolve = t.mock.method(directory, 'resolve')
        const errors = t.mock.method(console, 'error')
        const read = async () => {
          const response = await app.request('/api/sessions/summary?scope=navigation')
          equal(response.status, 200)
          const { sessions: rows } = await response.json()
          equal(rows.length, 2)
          equal(rows.find((r: { sessionId: string }) => r.sessionId === unbound).inferenceDefaults, null)
          return rows.find((r: { sessionId: string }) => r.sessionId === id).inferenceDefaults
        }
        const expected = { model: 'chosen', contextWindow: 999, reasoningEffort: 'high' }
        deepEqual(await read(), expected)
        equal(scans.mock.callCount(), 1)
        bots.update(bot.id, { config: { enabled: false } })
        equal(await read(), null)
        equal(scans.mock.callCount(), 1, 'disabled connection never reads deployments')
        assert.throws(() => policies.authorize(id, {} as never), /Connection is disabled/)
        bots.update(bot.id, { config: { enabled: true } })
        directory.setExecutionPolicy(() => ({ enabled: false, generation: 'paused' }))
        equal(await read(), null)
        directory.setExecutionPolicy(() => ({ enabled: true, generation: 'resumed' }))
        deepEqual(await read(), expected)
        equal(scans.mock.callCount(), 3)
        equal(resolve.mock.callCount(), 0)
        equal(errors.mock.callCount(), 0)
        scans.mock.mockImplementationOnce(() => { throw new Error('Synthetic deployment read failure') })
        errors.mock.mockImplementationOnce(() => {})
        equal(await read(), null)
        equal(scans.mock.callCount(), 4, 'a failed scan is not repeated for each row')
        equal(errors.mock.callCount(), 1, 'unexpected store failures remain observable')
        deepEqual(await read(), expected)
        assert.throws(() => policies.resolve(unbound))
        equal(policies.resolve(id)?.agent.model, expected.model)
      } finally { await sessions.stop(); store.close(); directory.disposeSensitiveCache() }
    })
  })

  test(`${Store.name}: legacy QQ inbox details are readable without an execution assignment`, async () => {
    await withTempWorkspace(async workspace => {
      const projectId = 'p'
      const bots = new BotInstanceStore({ projectId, path: join(workspace, 'connections.json') })
      const connection = bots.create('qq', 'Fixture', { appId: 'fixture', secret: 'fixture', enabled: true })
      const id = channelSessionId({ projectId, botInstanceId: connection.id, platform: 'qq', conversationId: 'group:fixture' })
      const alias = id.replace(/^channel-inbox:/, 'bot:')
      let broken = false
      const policies = botConversationPolicies(bots, {
        managed: () => false, resolve() { if (broken) throw new Error('Synthetic corrupt BOT policy store'); return undefined },
        authorize() { assert.fail('Read must not authorize execution') }, tools() { assert.fail('Read must not create tools') },
        prompt() { assert.fail('Read must not assemble a prompt') },
      })
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store, { projectId, conversationPolicies: policies, sessionIdentityAliases: { [alias]: id } })
      try {
        await store.saveState(id, { sessionId: id, projectId, segmentIndex: 0, mode: 'session', channelIdentityMigration: 1 })
        await store.createSessionLog(newPhysicalSessionId(id, 0, 1), [
          { role: 'user', content: 'Stored inbox message' }, { role: 'assistant', content: 'Legacy answer', usage },
        ])
        await sessions.start()
        const app = new Hono()
        let reason: string | undefined
        app.onError((error, c) => { reason = error.message; return c.text('Internal Server Error', 500) })
        sessionsApiPlugin(sessions)(app)
        const request = (id: string) => app.request(`/api/sessions/${encodeURIComponent(id)}/details`)
        for (const key of [id, alias]) {
          const response = await request(key)
          equal(response.status, 200, reason)
          const details = await response.json()
          equal(details.sessionId, id)
          equal(details.name, 'Stored inbox message')
          equal(details.usage.promptTokens, 120)
          equal(details.context.windowTokens, 999)
          equal(details.context.usedTokens, 120)
          equal(Object.hasOwn(details, 'subagentUsage'), false)
        }
        assert.throws(() => policies.resolve(id), /Explicit service assignment required/)
        assert.throws(() => policies.authorize(id, {} as never), /Explicit service assignment required/)
        broken = true
        equal((await request(id)).status, 500)
        equal(reason, 'Synthetic corrupt BOT policy store', 'Unexpected errors are not disguised as unavailable policy')
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: fallback title skips runtime context and uses the first user message`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store)
      const sessionId = 'web:fallback-title'
      try {
        await store.saveState(sessionId, { sessionId, segmentIndex: 0, mode: 'session' })
        await store.createSessionLog(newPhysicalSessionId(sessionId, 0, 1), [
          ...(['working-context', 'work', 'audience'] as const).map(kind => ({
            role: 'user' as const, name: 'runtime-context', content: [
              { type: 'text' as const, text: `<event type="runtime-context-${kind}" source="runtime-context" event-id="12345678-1234-4123-8123-123456789abc" />` },
              { type: 'text' as const, text: 'Runtime context snapshot, not a title' },
            ],
          })),
        ])
        await sessions.start()
        equal(await sessions.getFirstUserMessage(sessionId), null)
        await store.appendMessages(newPhysicalSessionId(sessionId, 0, 1), [
          { role: 'user', timestamp: new Date().toISOString(), content: [{ type: 'text', text: '<sender id="admin" />' }, { type: 'text', text: 'First actual user message' }] },
          { role: 'user', timestamp: new Date().toISOString(), content: 'Later user message' },
        ])
        equal(await sessions.getFirstUserMessage(sessionId), 'First actual user message')
        equal((await sessions.getSessionDetails(sessionId))?.name, 'First actual user message')
        const app = new Hono()
        sessionsApiPlugin(sessions)(app)
        equal((await (await app.request('/api/sessions/graph')).json()).sessions[0].title, 'First actual user message')
      } finally {
        await sessions.stop()
        store.close?.()
      }
    })
  })

  test(Store.name + ': self tool persists explicit metadata and completion separately from activity', async t => withTempWorkspace(async workspace => {
    const store: SessionStore = new Store(join(workspace, 'sessions'))
    await store.init()
    const bus = new Bus(), changed: string[] = []
    bus.on('session.changed', fact => changed.push(fact.sessionId))
    const sessions = makeManager(workspace, store, { projectId: 'p', bus })
    try {
      for (const id of ['web:self', 'web:other']) await store.saveState(id, { sessionId: id, projectId: 'p', mode: 'session', segmentIndex: 0, executionStatus: 'waiting', topic: id === 'web:self' ? 'Legacy' : undefined })
      await sessions.start()
      const service = new TopicService({ projectId: 'p', sessions, listStates: async () => Object.values(await store.listAllStates()), folders: {} as any, resolveAgent: () => undefined, changed: () => {} })
      const self = createSelfSessionHandler(sessions, () => service)
      const writeSelf = async (patch: unknown, ctx = context) => self.write('self.json', { content: JSON.stringify(patch) }, ctx)
      const baseTools = new Tools(workspace)
      const tools = new SessionTools(baseTools, workspace)
      const context = { projectId: 'p', sessionId: 'web:self', tools, signal: new AbortController().signal } as ExecutionContext
      const paths = JSON.parse(await self.read('self.json', context))
      deepEqual(Object.keys(paths).sort(), ['completed', 'focus', 'topic'])
      for (const key of ['cwd', 'projectDir', 'workdir']) {
        await assert.rejects(writeSelf({ [key]: workspace }), /Unknown/)
      }
      const topic = 'Explicit title'
      const receipt = await writeSelf({ topic: topic, focus: 'Discovery', completed: true })
      equal(JSON.parse(receipt as string).completed, true)
      equal(sessions.getSessionState('web:self')?.executionStatus, 'waiting')
      equal(sessions.getSessionState('web:other')?.completed, undefined)
      const saved = await store.getState('web:self')
      equal(saved?.completed, true)
      equal(saved?.topic, topic)
      equal(sessions.listSessions().find(s => s.sessionId === 'web:self')?.completed, true)
      const app = new Hono(); sessionsApiPlugin(sessions)(app)
      const graph = await (await app.request('/api/sessions/graph')).json()
      equal(graph.sessions.find((s: any) => s.sessionId === 'web:self').completed, true)
      for (const patch of [null, [], { title: null }, { completed: 0 }, { sessionId: 'web:other', completed: false }, { completed: 'yes' }, { topic: { goal: 'missing title' } }, { topic: {} }, {}]) {
        await assert.rejects(writeSelf(patch))
      }
      await assert.rejects(service.create({ topic: 'Forbidden' }, 'web:other'), /Topic|Forbidden|actor|exist/i)
      await assert.rejects(writeSelf({ completed: false }, { ...context, projectId: 'wrong' }), /Project/)
      const changedBeforeFailure = changed.length
      const failure = t.mock.method(store, 'saveState', async () => { throw new Error('synthetic metadata disk failure') })
      await assert.rejects(writeSelf({ topic: 'Not committed', completed: false }), /disk failure/)
      equal(sessions.getSessionState('web:self')?.completed, true)
      equal(sessions.getSessionState('web:self')?.topic, topic)
      equal(changed.length, changedBeforeFailure)
      assert(changed.includes('web:self'))
      failure.mock.restore()
      const stale = await self.read('self.json', context)
      await writeSelf({ focus: 'Changed meanwhile' })
      await assert.rejects(sessions.updateSelfMetadata('web:self', { completed: false }, stale), /changed during editing/)
      await assert.rejects(Promise.resolve(self.write('self.json', { content: '{bad json}' }, context)), /Invalid JSON/)
      await assert.rejects(sessions.updateSelfMetadata('web:self', { topic: 'x'.repeat(121) }), /120/)
      await assert.rejects(sessions.updateSelfMetadata('web:self', { focus: 'x'.repeat(4001) }), /4000/)
      await self.write('self.json', { content: await self.read('self.json', context) }, context)
      await sessions.stop()
      await sessions.start()
      equal(sessions.getSessionState('web:self')?.completed, true)
      await writeSelf({ completed: false })
      equal((await store.getState('web:self'))?.completed, false)
      equal((await store.getState('web:self'))?.topic, topic)
    } finally { await sessions.stop(); store.close?.() }
  }))

  test(`${Store.name}: leaf calls omit the inapplicable subagent usage column`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store)
      try {
        await store.saveState('web:leaf', { sessionId: 'web:leaf', segmentIndex: 0, mode: 'call' })
        await store.createSessionLog(newPhysicalSessionId('web:leaf', 0, 1), [{ role: 'assistant', usage }])
        await sessions.start()
        const details = await sessions.getSessionDetails('web:leaf')
        equal(details?.usage?.totalTokens, 150)
        equal(Object.hasOwn(details!, 'subagentUsage'), false)
      } finally {
        await sessions.stop()
        store.close?.()
      }
    })
  })
  test(`${Store.name}: details use runtime budget and actual handoff policy, not catalog limits`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      let windowTokens = 400_000
      const policy = { enabled: false, low: .6, high: .9, windowTokens: 400_000 }
      const sessions = makeManager(workspace, store, {
        getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: windowTokens, temperature: 0 }),
        handoffManager: { getContextPolicy: () => policy } as SessionManagerDeps['handoffManager'],
      })
      try {
        await store.saveState('web:budget', { sessionId: 'web:budget', segmentIndex: 0, config: { model: 'unlisted' } })
        await store.createSessionLog(newPhysicalSessionId('web:budget', 0, 1), [{ role: 'assistant', usage }])
        await sessions.start()
        const details = await sessions.getSessionDetails('web:budget')
        equal(details?.context.windowTokens, 400_000)
        deepEqual(details?.context.handoff, policy)
        // Read the Project's current runtime config on every request.
        windowTokens = 250_000
        equal((await sessions.getSessionDetails('web:budget'))?.context.windowTokens, 250_000)
        deepEqual((await sessions.getSessionDetails('web:budget'))?.context.handoff, policy)
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  for (const platform of ['qq', 'discord', 'feishu']) test(`${Store.name}: ${platform} conversation PATCH persists only selected overrides and null restores inherited settings`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const key = `bot:project-a:bot-a:${platform}:group%3Aa`
      const peer = `bot:project-a:bot-a:${platform}:group%3Ab`
      const legacy = `${platform}:legacy`
      const sessions = makeManager(workspace, store)
      try {
        await store.saveState(key, { sessionId: key, segmentIndex: 0, mode: 'session' })
        await store.saveState(peer, { sessionId: peer, segmentIndex: 0, mode: 'session' })
        await store.saveState(legacy, { sessionId: legacy, segmentIndex: 0, mode: 'session' })
        await sessions.start()
        const app = new Hono()
        sessionsApiPlugin(sessions)(app)
        const config = { model: `${platform}-override`, thinking: { type: 'enabled' }, reasoningEffort: 'high' }
        const response = await app.request(`/api/sessions/${encodeURIComponent(key)}/config`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config),
        })
        equal(response.status, 200)
        deepEqual(await response.json(), { key, config })
        deepEqual(sessions.getSessionConfig(peer), {})
        const graph = await (await app.request('/api/sessions/graph')).json()
        for (const id of [key, peer, legacy]) {
          deepEqual(graph.sessions.find((s: { sessionId: string }) => s.sessionId === id).inferenceDefaults, { model: 'fixture', contextWindow: 999 })
        }
        const defaults = sessions.getSessionInferenceDefaults.bind(sessions)
        const unavailable = t.mock.method(sessions, 'getSessionInferenceDefaults', (id: string) => {
          if (id === key) throw new Error('Synthetic disabled binding')
          return defaults(id)
        })
        try {
          const response = await app.request('/api/sessions/graph')
          equal(response.status, 200, 'A disabled binding must not break the conversation list')
          const graph = await response.json()
          equal(graph.sessions.find((s: { sessionId: string }) => s.sessionId === key).inferenceDefaults, null)
          deepEqual(graph.sessions.find((s: { sessionId: string }) => s.sessionId === peer).inferenceDefaults, { model: 'fixture', contextWindow: 999 })
        } finally { unavailable.mock.restore() }
        await sessions.stop()
        const restarted = makeManager(workspace, store)
        try {
          await restarted.start()
          deepEqual(restarted.getSessionConfig(key), config)
          deepEqual(restarted.getSessionConfig(peer), {})
          equal(restarted.getSessionInferenceDefaults(key)?.model, 'fixture')
          const http = new Hono()
          sessionsApiPlugin(restarted)(http)
          equal((await http.request(`/api/sessions/${encodeURIComponent(key)}/config`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: null, thinking: null, reasoningEffort: null }),
          })).status, 200)
          deepEqual(restarted.getSessionConfig(key), {})
          equal((await store.getState(key))?.config, undefined)
        } finally { await restarted.stop() }
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: committed creation, metadata, configuration and deletion invalidate the session catalog`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const bus = new Bus()
      const changed: Array<{ id: string; exists: boolean }> = []
      const hints: Array<true | undefined> = []
      const sessions = makeManager(workspace, store, { bus })
      bus.on('session.changed', ({ sessionId, metadataOnly }) => {
        changed.push({ id: sessionId, exists: !!sessions.getSessionState(sessionId) })
        hints.push(metadataOnly)
      })
      try {
        await sessions.start()
        await sessions.buildSession('web:new')
        assert.deepEqual(changed, [{ id: 'web:new', exists: true }])
        await sessions.setSessionConfig('web:new', { model: 'fixture' })
        await sessions.unsetSessionConfig('web:new', 'model')
        await sessions.setSessionConfig('web:new', { model: 'fixture' })
        await sessions.resetSessionConfig('web:new')
        assert.equal(changed.length, 5)
        await sessions.updateConversationMetadata('web:new', { topic: 'Updated', focus: 'Refresh metadata' })
        assert.equal(changed.length, 6)
        await sessions.updateSelfMetadata('web:new', { focus: 'Self update', completed: false })
        assert.deepEqual(hints, [undefined, true, true, true, true, true, true])
        await sessions.deleteSession('web:new')
        assert.deepEqual(changed.at(-1), { id: 'web:new', exists: false })
        assert.equal(hints.at(-1), undefined, 'deletion must retain broad invalidation')
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: failed metadata saves do not publish session changes`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const bus = new Bus()
      const sessions = makeManager(workspace, store, { bus })
      try {
        await sessions.start()
        await sessions.buildSession('web:one')
        let notifications = 0
        bus.on('session.changed', () => notifications++)
        const save = t.mock.method(store, 'saveState', async () => { throw new Error('synthetic disk failure') })
        try {
          await assert.rejects(sessions.setSessionConfig('web:one', { model: 'fixture' }), /synthetic disk failure/)
          await assert.rejects(sessions.updateConversationMetadata('web:one', { topic: 'Updated', focus: 'Discussion' }), /synthetic disk failure/)
          await assert.rejects(sessions.buildSession('web:two'), /synthetic disk failure/)
          assert.equal(notifications, 0)
        } finally { save.mock.restore() }
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: rename updates canonical topic without changing identity or history`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const bus = new Bus()
      const renamed: string[] = []
      bus.on('session.renamed', fact => renamed.push(fact.sessionId))
      const sessions = makeManager(workspace, store, { bus })
      try {
        await store.saveState('web:rename', {
          sessionId: 'web:rename', segmentIndex: 0, mode: 'session', sessionKind: 'topic',
          topic: 'Original topic',
        })
        await store.createSessionLog(newPhysicalSessionId('web:rename', 0, 1), [
          { role: 'user', content: 'Original message' },
        ])
        await sessions.start()
        const app = new Hono()
        sessionsApiPlugin(sessions)(app)
        const patch = (body: unknown, key = 'web:rename') => app.request(`/api/sessions/${key}/name`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        })
        const before = structuredClone(sessions.getSessionState('web:rename')!)
        equal((await patch({ name: '  Renamed conversation  ' })).status, 200)
        equal(sessions.getSessionState('web:rename')?.topic, 'Renamed conversation')
        deepEqual(sessions.getSessionState('web:rename'), { ...before, topic: 'Renamed conversation' })
        equal((await sessions.getSessionDetails('web:rename'))?.name, 'Renamed conversation')
        equal((await (await app.request('/api/sessions/graph')).json()).sessions[0].title, 'Renamed conversation')
        equal((await store.listSessions())[0].topic, 'Renamed conversation')
        equal(sessions.listSessions()[0].name, 'Renamed conversation')
        equal(await sessions.getFirstUserMessage('web:rename'), 'Original message')
        deepEqual(renamed, ['web:rename'])
        for (const invalid of [null, [], {}, { name: '' }, { name: '  ' }, { name: 42 }, { name: null },
          { name: 'a'.repeat(121) }, { name: 'two\nlines' }, { name: 'bad\u0000name' },
          { name: 'valid', sessionId: 'web:other' }]) equal((await patch(invalid)).status, 400)
        equal((await app.request('/api/sessions/web:rename/name', { method: 'PATCH', body: '{' })).status, 400)
        equal((await patch({ name: 'No creation' }, 'web:missing')).status, 404)
        const denied = new Hono()
        sessionsApiPlugin(sessions, { authorizeRename: () => false })(denied)
        equal((await denied.request('/api/sessions/web:rename/name', { method: 'PATCH', body: '{"name":"denied"}' })).status, 401)
        deepEqual(renamed, ['web:rename'])
        await sessions.renameSession('web:rename', 'x'.repeat(120))
        await sessions.setSessionConfig('web:rename', { model: 'fixture' })
        equal((await store.getState('web:rename'))?.topic, 'x'.repeat(120), 'Later metadata saves retain the name')
        await sessions.stop()
        const restarted = makeManager(workspace, store)
        await restarted.start()
        try { equal((await restarted.getSessionDetails('web:rename'))?.name, 'x'.repeat(120)) }
        finally { await restarted.stop() }
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: historical generated titles remain readable`, async () => withTempWorkspace(async workspace => {
    const store: SessionStore = new Store(join(workspace, 'sessions'))
    await store.init()
    const sessions = makeManager(workspace, store)
    try {
      await store.saveState('web:legacy', { sessionId: 'web:legacy', segmentIndex: 0, generatedTitle: 'Historical title' })
      await sessions.start()
      equal((await sessions.getSessionDetails('web:legacy'))?.name, 'Historical title')
      await sessions.renameSession('web:legacy', 'Explicit title')
      equal((await sessions.getSessionDetails('web:legacy'))?.name, 'Explicit title')
      equal((await store.getState('web:legacy'))?.generatedTitle, 'Historical title')
    } finally { await sessions.stop(); store.close?.() }
  }))

  test(`${Store.name}: failed rename does not publish optimistic metadata or notifications`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const bus = new Bus()
      let notifications = 0
      bus.on('session.renamed', () => notifications++)
      const sessions = makeManager(workspace, store, { bus })
      try {
        await store.saveState('web:one', { sessionId: 'web:one', segmentIndex: 0, name: 'Before' })
        await sessions.start()
        const save = t.mock.method(store, 'saveState', async () => { throw new Error('synthetic disk failure') })
        await assert.rejects(sessions.renameSession('web:one', 'After'), /synthetic disk failure/)
        equal(sessions.getSessionState('web:one')?.name, 'Before')
        equal((await store.getState('web:one'))?.name, 'Before')
        equal(notifications, 0)
        save.mock.restore()
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: remote details use current registry metadata and explicit availability`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      let availability: WorkdirState = { node: 'online', workdir: { online: true } }
      let inventory: NodeInventoryResponse = { version: 1, nodes: [{
        nodeId: 'child', displayName: 'Registered Child', role: 'child', connection: 'connected',
        executionProtocol: 'compatible', support: { operations: [] }, workdirs: [{ version: 2 as const, nodeId: 'child', workdirId: 'folder', displayName: 'Registered Folder', displayPath: '/child/not-a-main-path', online: true, support: { operations: ['filesystem.read','filesystem.write','workdir.git.status','workdir.git.diff','workdir.identity','workdir.process.execute','workdir.process.execute-once','workdir.process.reconcile'] } }],
      }] }
      try {
        const sessions = makeManager(workspace, store, {
          workdirLookup: () => availability,
          getNodeInventory: () => inventory,
        })
        await sessions.start()
        await sessions.buildSession('web:remote', undefined, { workdir: {
          version: 2, nodeId: 'child', workdirId: 'folder',
          displayName: 'Untrusted renderer label', displayPathSnapshot: 'Z:\\untrusted',
        } })
        deepEqual((await sessions.getSessionDetails('web:remote'))?.workdir, {
          kind: 'remote', nodeId: 'child', nodeName: 'Registered Child', displayName: 'Registered Folder',
          displayPath: '/child/not-a-main-path', available: true, availability: 'available',
        })
        inventory = { version: 1, nodes: [{
          ...inventory.nodes[0], displayName: 'Renamed Child', connection: 'offline',
          workdirs: [{ ...inventory.nodes[0].workdirs[0], displayPath: '/child/moved', online: false }],
        }] }
        availability = { node: 'offline' }
        const restarted = makeManager(workspace, store, {
          workdirLookup: () => availability,
          getNodeInventory: () => inventory,
        })
        await restarted.start()
        deepEqual((await restarted.getSessionDetails('web:remote'))?.workdir, {
          kind: 'remote', nodeId: 'child', nodeName: 'Renamed Child', displayName: 'Registered Folder',
          displayPath: '/child/moved', available: false, availability: 'node-offline',
        })
        inventory = { version: 1, nodes: [{ ...inventory.nodes[0], connection: 'revoked', workdirs: [] }] }
        availability = { node: 'revoked' }
        deepEqual((await restarted.getSessionDetails('web:remote'))?.workdir, {
          kind: 'remote', nodeId: 'child', nodeName: 'Renamed Child', displayPath: null,
          available: false, availability: 'workdir-revoked',
        })
        for (const [state, reason] of [
          [{ node: 'missing' }, 'node-missing'],
          [{ node: 'online' }, 'workdir-missing'],
          [{ node: 'online', workdir: { online: false } }, 'workdir-offline'],
          [{ node: 'online', incompatible: true, workdir: { online: true } }, 'incompatible'],
        ] as const) {
          availability = state
          inventory = { version: 1, nodes: [] }
          deepEqual((await restarted.getSessionDetails('web:remote'))?.workdir, {
            kind: 'remote', nodeId: 'child', displayPath: null, available: false, availability: reason,
          })
        }
      } finally {
        store.close?.()
      }
    })
  })

  test(`${Store.name}: missing delegate cache reports preserve parent hits and independent coverage`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store)
      try {
        for (const state of [
          { sessionId: 'web:cache-parent', mode: 'session' as const, segmentIndex: 0 },
          { sessionId: 'cache-child', mode: 'task' as const, parentSessionId: 'web:cache-parent', segmentIndex: 0 },
        ]) {
          await store.saveState(state.sessionId, state)
          const tokens = { promptTokens: 100, completionTokens: 10, totalTokens: 110 }
          await store.createSessionLog(newPhysicalSessionId(state.sessionId, 0, 1), [
            { type: 'model_usage', sessionId: state.sessionId, id: state.sessionId,
              usage: state.mode === 'session' ? { ...tokens, cachedTokens: 80 } : tokens },
          ])
        }
        await sessions.start()
        const details = await sessions.getSessionDetails('web:cache-parent')
        deepEqual(details?.usage, { promptTokens: 200, completionTokens: 20, totalTokens: 220,
          cachedTokens: 80, cacheReportedPromptTokens: 100 })
        deepEqual(details?.subagentUsage, { promptTokens: 100, completionTokens: 10, totalTokens: 110 })
      } finally { await sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: reported cache-read tokens survive the session usage total`, async () => {
    await withTempWorkspace(async (workspace) => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const cached = { promptTokens: 100, completionTokens: 5, totalTokens: 105, cachedTokens: 80 }
      const zeroHits = { promptTokens: 20, completionTokens: 2, totalTokens: 22, cachedTokens: 0 }
      try {
        await store.saveState('web:cache', { sessionId: 'web:cache', segmentIndex: 0 })
        await store.createSessionLog(newPhysicalSessionId('web:cache', 0, 1), [
          { type: 'model_usage', sessionId: 'web:cache', id: 'cache-hit', usage: cached },
          { type: 'model_usage', sessionId: 'web:cache', id: 'cache-miss', usage: zeroHits },
        ])
        const sessions = makeManager(workspace, store)
        await sessions.start()
        try {
          const details = await sessions.getSessionDetails('web:cache')
          deepEqual(details?.usage, {
            promptTokens: 120, completionTokens: 7, totalTokens: 127, cachedTokens: 80,
          })
          deepEqual(details?.subagentUsage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 })
          equal(details?.usageIncomplete, false)
        } finally {
          await sessions.stop()
        }

        // Missing reports must not erase known hits or count unknown inputs as misses.
        await store.createSessionLog(newPhysicalSessionId('web:mixed', 0, 1), [
          { type: 'model_usage', sessionId: 'web:mixed', id: 'reported', usage: cached },
          { type: 'model_usage', sessionId: 'web:mixed', id: 'unreported', usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
        ])
        await store.saveState('web:mixed', { sessionId: 'web:mixed', segmentIndex: 0 })
        const mixed = makeManager(workspace, store)
        await mixed.start()
        try {
          const details = await mixed.getSessionDetails('web:mixed')
          deepEqual(details?.usage, { promptTokens: 110, completionTokens: 6, totalTokens: 116,
            cachedTokens: 80, cacheReportedPromptTokens: 100 })
          equal(details?.usageIncomplete, false)
        } finally {
          await mixed.stop()
        }
      } finally {
        store.close?.()
      }
    })
  })

  test(`${Store.name}: details are read-only, preserve selected context and flag incomplete legacy usage`, async () => {
    await withTempWorkspace(async (workspace) => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      try {
        await store.saveState('web:one', { sessionId: 'web:one', segmentIndex: 1, workspaceRoot: 'web:owner' })
        await store.createSessionLog(newPhysicalSessionId('web:one', 0, 1), [
          { previous_physical_id: null },
          { role: 'user', content: '<sender name="Human"/> Actual question' },
          { role: 'assistant', content: 'old', usage: earlier },
        ])
        await store.createSessionLog(newPhysicalSessionId('web:one', 1, 1), [
          { previous_physical_id: newPhysicalSessionId('web:one', 0, 1) },
          { role: 'assistant', content: 'new', usage },
          { role: 'assistant', content: 'copied usage', usage },
          { role: 'assistant', content: 'invalid fractional usage', usage: { ...usage, promptTokens: 1.5 } },
          { role: 'tool', usage: { promptTokens: 9999 } },
        ])
        const sessions = makeManager(workspace, store)
        await sessions.start()
        const app = new Hono()
        sessionsApiPlugin(sessions)(app)
        const before = await readdir(join(workspace, 'sessions'), { recursive: true })
        for (const url of [
          '/api/sessions/web:missing/details',
          '/api/sessions/web:one/details?physicalId=web_other-0',
          '/api/sessions/web:one/details?physicalId=web_one-2',
          '/api/sessions/web:one/details?physicalId=',
        ]) equal((await app.request(url)).status, 404)
        equal(sessions.getSessionState('web:missing'), null)
        deepEqual(await readdir(join(workspace, 'sessions'), { recursive: true }), before)
        deepEqual(await (await app.request('/api/sessions/web:one/details')).json(), {
          sessionId: 'web:one', name: 'Actual question', topic: '',
          workdir: { kind: 'local', displayPath: sessionWorkspacePath(workspace, 'web:owner'), nodeId: 'local', available: true, availability: 'available' },
          usage, usageScope: 'session', subagentUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, usageIncomplete: true,
          context: { usedTokens: 120, windowTokens: 999 },
        })

        test(`${Store.name}: total usage includes nested task/call ownership but excludes forks, peers and other projects`, async () => {
          await withTempWorkspace(async workspace => {
            const store: SessionStore = new Store(join(workspace, 'sessions'))
            await store.init()
            const states = [
              { sessionId: 'web:owner', mode: 'session' as const, segmentIndex: 1 },
              { sessionId: 'task', mode: 'task' as const, parentSessionId: 'web:owner', segmentIndex: 0 },
              { sessionId: 'call', mode: 'call' as const, parentSessionId: 'task', segmentIndex: 0 },
              { sessionId: 'fork', mode: 'session' as const, parentSessionId: 'web:owner', segmentIndex: 0 },
              { sessionId: 'peer', mode: 'task' as const, parentSessionId: null, segmentIndex: 0 },
              { sessionId: 'foreign', mode: 'call' as const, parentSessionId: 'web:owner', segmentIndex: 0, projectId: 'elsewhere' },
            ]
            const sessions = makeManager(workspace, store)
            try {
              for (const state of states) {
                await store.saveState(state.sessionId, state)
                for (let segment = 0; segment <= state.segmentIndex; segment++) {
                  await store.createSessionLog(newPhysicalSessionId(state.sessionId, segment, 1), [
                    { type: 'model_usage', sessionId: state.sessionId, id: `${state.sessionId}-${segment}`, usage },
                    { role: 'assistant', usage },
                  ])
                }
              }
              await sessions.start()
              const details = await sessions.getSessionDetails('web:owner', newPhysicalSessionId('web:owner', 0, 1))
              deepEqual(details?.usage, { promptTokens: 480, completionTokens: 120, totalTokens: 600 })
              deepEqual(details?.subagentUsage, { promptTokens: 240, completionTokens: 60, totalTokens: 300 })
              equal(details?.usageIncomplete, false)
              equal(details?.context.usedTokens, 120)
              await sessions.stop()
              const restarted = makeManager(workspace, store)
              await restarted.start()
              try { deepEqual((await restarted.getSessionDetails('web:owner'))?.usage, details?.usage) }
              finally { await restarted.stop() }
            } finally { await sessions.stop(); store.close?.() }
          })
        })
        const segment = await sessions.getSessionDetails('web:one', newPhysicalSessionId('web:one', 0, 1))
        deepEqual(segment?.usage, usage)
        equal(segment?.context.usedTokens, 40)
        for (const [id, workdir, expected] of [
          ['folder', localFolderWorkdirRef('p'), { kind: 'local', displayPath: join(workspace, 'folder'), nodeId: 'local', available: true, availability: 'available' }],
          ['remote', { version: 2 as const, nodeId: 'child', workdirId: 'p', displayPathSnapshot: '/opaque/child/path' },
            { kind: 'remote', displayPath: null, nodeId: 'child', available: true, availability: 'available' }],
          ['unknown-remote', { version: 2 as const, nodeId: 'child', workdirId: 'p' },
            { kind: 'remote', displayPath: null, nodeId: 'child', available: true, availability: 'available' }],
          ['offline-remote', { version: 2 as const, nodeId: 'child', workdirId: 'offline', displayPathSnapshot: 'Z:\\offline' },
            { kind: 'remote', displayPath: null, nodeId: 'child', available: false, availability: 'node-offline' }],
          ['offline-local', { version: 2 as const, nodeId: 'local', workdirId: 'offline', displayPathSnapshot: 'Z:\\untrusted' },
            { kind: 'local', displayPath: null, nodeId: 'local', available: false, availability: 'node-offline' }],
        ] as const) {
          await sessions.buildSession(id, undefined, { workdir })
          await sessions.setSessionConfig(id, { model: 'unlisted' })
          const details = await sessions.getSessionDetails(id)
          deepEqual(details?.workdir, expected)
          equal(details?.name, null)
          equal(details?.usage, null)
          deepEqual(details?.context, { usedTokens: null, windowTokens: 999 })
        }
      } finally {
        store.close?.()
      }
    })
  })

  test(`${Store.name}: send validates before mutation and persists settings before admission`, async () => {
    await withTempWorkspace(async (workspace) => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const sessions = makeManager(workspace, store)
      await sessions.start()
      const app = new Hono()
      sessionsApiPlugin(sessions)(app)
      const channel = new WebChannel(new Bus(), { authorize: () => true, workspace, sessionManager: sessions })
      const admitted: Array<unknown> = []
      channel.setReceiver(async (message) => {
        const id = `web:${message.chatId}`
        admitted.push({ config: structuredClone(sessions.getSessionConfig(id)), retry: message.retry })
        deepEqual((await store.getState(id))?.config ?? {}, JSON.parse(JSON.stringify(sessions.getSessionConfig(id))))
        return { status: 'accepted', sessionId: id, inputId: message.messageId }
      })
      await channel.start(app)
      const send = (body: unknown) => app.request('/api/chat/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      try {
        for (const config of invalidConfigs) {
          equal((await send({ chatId: 'draft', content: 'hi', parentChatId: 'parent', config })).status, 400)
          equal(sessions.getSessionState('web:draft'), null)
        }
        for (const body of [null, [], true, 3]) equal((await send(body)).status, 400)
        for (const field of [
          { chatId: 7 }, { content: [] }, { media: [7] }, { retry: 'true' },
          { parentSessionId: {} }, { forkAt: -1 }, { stream: 'false' },
        ]) {
          equal((await send({ chatId: 'invalid-envelope', content: 'hi', config: { reasoningEffort: 'high' }, ...field })).status, 400)
          equal(sessions.getSessionState('web:invalid-envelope'), null)
        }
        equal((await app.request('/api/chat/send', { method: 'POST', body: '{' })).status, 400)
        equal((await send({
          chatId: 'retired-stream', content: 'must not admit', stream: true,
          parentChatId: 'parent', config: { reasoningEffort: 'high' },
        })).status, 410)
        equal(sessions.getSessionState('web:retired-stream'), null)
        equal(admitted.length, 0)
        const config = { model: 'other', thinking: { type: 'disabled' }, reasoningEffort: 'max' }
        equal((await send({ chatId: 'draft', content: 'hi', stream: false, config })).status, 200)
        deepEqual(sessions.getSessionConfig('web:draft'), config)
        const restarted = makeManager(workspace, store)
        await restarted.start()
        deepEqual(restarted.getSessionConfig('web:draft'), config)
        equal((await send({
          chatId: 'draft', retry: true, stream: false,
          config: { model: null, thinking: null, reasoningEffort: null },
        })).status, 200)
        deepEqual(sessions.getSessionConfig('web:draft'), {})
        equal(admitted.length, 2)
        const patch = (body: unknown) => app.request('/api/sessions/web:draft/config', {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        })
        for (const body of invalidConfigs) {
          equal((await patch(body)).status, 400)
          deepEqual(sessions.getSessionConfig('web:draft'), {})
        }
        equal((await patch({ model: 'fixture', thinking: { type: 'enabled' }, reasoningEffort: 'high' })).status, 200)
        equal((await patch({ model: null, thinking: null, reasoningEffort: null })).status, 200)
        deepEqual((await store.getState('web:draft'))?.config ?? {}, {})
        await sessions.buildSession('web:parent', undefined, { folderId: 'p', workdir: localFolderWorkdirRef('p') })
        equal((await send({ chatId: 'child', content: 'fork', parentChatId: 'parent', forkAt: 2, stream: false, config })).status, 200)
        const child = sessions.getSessionState('web:child')
        equal(child?.folderId, 'p')
        deepEqual(child?.parent, { id: 'web:parent', index: 2 })
        deepEqual(child?.workdir, localFolderWorkdirRef('p'))
        equal((await send({ chatId: 'legacy', content: 'unchanged', stream: false })).status, 200)
        equal(sessions.getSessionState('web:legacy'), null)
        const count = admitted.length
        const saveState = store.saveState.bind(store)
        store.saveState = async () => { throw new Error('fixture config failure') }
        equal((await send({ chatId: 'draft', content: 'must not admit', stream: false, config })).status, 500)
        equal(admitted.length, count)
        deepEqual(sessions.getSessionConfig('web:draft'), {})
        store.saveState = saveState
        const response = await send({ chatId: 'draft', content: 'Default JSON admission', config })
        equal(response.status, 200)
        assert(response.headers.get('Content-Type')?.includes('application/json'))
        const receipt = await response.json()
        equal(receipt.chatId, 'draft')
        equal(typeof receipt.requestId, 'string')
      } finally {
        await channel.stop()
        store.close?.()
      }
    })
  })

  test(`${Store.name}: first-send settings reach the provider and usage survives restart`, async () => {
    await withTempWorkspace(async (workspace) => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const calls: Array<Parameters<LLMProvider['chat']>[2]> = []
      const sessions = makeManager(workspace, store, {
        handoffManager: { shouldHandoff: () => false } as unknown as SessionManagerDeps['handoffManager'],
        tools: new Tools(workspace),
        context: { buildSystemPromptDetails: async () => ({ systemPrompt: 'Synthetic context', sections: [] }) } as unknown as SessionManagerDeps['context'],
        agentTypes: {
          resolve: () => ({ name: 'general', description: '', prompt: '', defaultMode: 'session', source: 'builtin' }),
        } as unknown as SessionManagerDeps['agentTypes'],
        provider: {
          name: 'fixture', listModels: () => ['fixture'],
          chat: async (_messages, _tools, request) => {
            calls.push(request)
            return { content: 'answer', toolCalls: [], usage }
          },
        },
      })
      await sessions.start()
      const channel = new WebChannel(new Bus(), { authorize: () => true, workspace, sessionManager: sessions })
      channel.setReceiver(async (message) => {
        await sessions.dispatch(message, {
          model: 'fixture', contextWindow: 8000, temperature: 0,
          thinking: { type: 'enabled' }, reasoningEffort: 'high',
        })
        return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
      })
      const app = new Hono()
      await channel.start(app)
      try {
        for (const [chatId, config] of [
          ['configured', { thinking: { type: 'disabled' }, reasoningEffort: 'max' }],
          ['fallback', { thinking: null, reasoningEffort: null }],
          ['low-effort', { thinking: { type: 'enabled' }, reasoningEffort: 'low' }],
          ['no-thinking', { thinking: { type: 'disabled' }, reasoningEffort: null }],
          ['medium-effort', { thinking: { type: 'enabled' }, reasoningEffort: 'medium' }],
          ['xhigh-effort', { thinking: { type: 'enabled' }, reasoningEffort: 'xhigh' }],
        ]) {
          const response = await app.request('/api/chat/send', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId, content: 'actual first question', stream: false, config }),
          })
          equal(response.status, 200, await response.text())
          while (sessions.getSessionState(`web:${chatId}`)?.executionStatus !== 'completed') {
            await new Promise(resolve => setTimeout(resolve, 2))
          }
        }
        equal(calls.length, 6)
        deepEqual(calls[0]?.thinking, { type: 'disabled' })
        equal(calls[0]?.reasoningEffort, 'max')
        deepEqual(calls[1]?.thinking, { type: 'enabled' })
        equal(calls[1]?.reasoningEffort, 'high')
        equal(calls[2]?.reasoningEffort, 'low')
        deepEqual(calls[3]?.thinking, { type: 'disabled' })
        equal(calls[3]?.reasoningEffort, 'high')
        equal(calls[4]?.reasoningEffort, 'medium')
        equal(calls[5]?.reasoningEffort, 'xhigh')
        await sessions.stop()
        const restarted = makeManager(workspace, store)
        await restarted.start()
        equal(restarted.getSessionConfig('web:low-effort')?.reasoningEffort, 'low')
        equal(restarted.getSessionConfig('web:medium-effort')?.reasoningEffort, 'medium')
        equal(restarted.getSessionConfig('web:xhigh-effort')?.reasoningEffort, 'xhigh')
        deepEqual(restarted.getSessionConfig('web:no-thinking')?.thinking, { type: 'disabled' })
        equal(restarted.getSessionConfig('web:no-thinking')?.reasoningEffort, undefined)
        const details = await restarted.getSessionDetails('web:configured')
        deepEqual(details?.usage, usage)
        equal(details?.name, 'actual first question')
        equal(details?.context.usedTokens, 120)
        await restarted.stop()
      } finally {
        await sessions.stop()
        await channel.stop()
        store.close?.()
      }
    })
  })
}
