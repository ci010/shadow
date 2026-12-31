import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Bus } from '../bus/bus.ts'
import { ContextBuilder } from '../agent/context/builder.ts'
import { IdentityManager } from '../agent/identity.ts'
import { BackgroundTaskManager } from '../agent/background-task.ts'
import { AgentTypesManager } from '../agent/types/manager.ts'
import { EventService } from '../events/service.ts'
import { Tools } from '../tools/registry.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { sessionWorkspacePath } from '../utils/paths.ts'
import { readOutputSpill, spillOutputPreview } from '../utils/output-spill.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { HandoffManager } from './handoff/manager.ts'
import { SessionManager } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionState, SessionStore } from './session-store.ts'
import { inside, inspectDrafts, safeDeliveryName, SessionRetirement } from './retirement.ts'
import { RETIREMENT_INACTIVITY_DAYS } from './retirement-contract.ts'
import { Hono } from 'hono'
import { registerRetirementRoutes } from './retirement-routes.ts'

const id = 'web:chat-retirement-fixture'
const old = new Date(Date.now() - 6 * 86_400_000).toISOString()
const llm = { model: 'fixture', contextWindow: 128_000, temperature: 0 }
const receipt = { retiredAt: new Date().toISOString(), fingerprint: 'a'.repeat(64), assessorSessionId: 'retirement:fixture', reason: 'Verified completed' }
const completed = { outcome: 'complete', reason: 'No remaining work or useful knowledge', knowledge: 'none', knowledgeFiles: [], files: [] }

async function fixture(workspace: string, store: SessionStore, answer: () => Promise<unknown> = async () => completed) {
  await store.init()
  const state: SessionState = { sessionId: id, segmentIndex: 0, physicalIdVersion: 2,
    projectId: 'default', mode: 'session', executionStatus: 'completed', lastUserMessageAt: old,
    lastActivityAt: new Date().toISOString() }
  await store.saveState(id, state)
  await store.createSessionLog(physicalSessionId(state), [{ role: 'user', content: 'Done task', timestamp: old },
    { role: 'assistant', content: 'Finished', timestamp: new Date().toISOString() }])
  const provider: LLMProvider = {
    name: 'fixture', listModels: () => ['fixture'],
    async chat(_messages, tools) {
      assert.equal(tools?.length ?? 0, 0, 'This domain fixture does not register tools')
      return { content: JSON.stringify(await answer()), toolCalls: [] }
    },
  }
  const bus = new Bus()
  const agentTypes = new AgentTypesManager(workspace)
  await agentTypes.load()
  const context = new ContextBuilder(workspace)
  context.register({ name: 'role', getPromptSection: ctx => ctx.agent.prompt })
  const events = new EventService(workspace, bus, (key, input) => sessions.deliver(key, input))
  const backgroundTasks = new BackgroundTaskManager(bus, events)
  const sessions: SessionManager = new SessionManager({
    workspace, projectId: 'default', store, bus, provider, agentTypes, context,
    tools: new Tools(workspace), events, backgroundTasks, identity: new IdentityManager(workspace, 'default'),
    handoffManager: new HandoffManager(provider, llm.contextWindow, { autoHandoff: false }, workspace, store),
    getLlmRuntimeConfig: () => llm,
  })
  await sessions.start()
  return { sessions, assess: answer, state: sessions.getSessionState(id)!, async close() {
    await sessions.stop(); await backgroundTasks.stop(); await events.stop(); store.close?.()
  } }
}

test('retirement eligibility uses five days; enablement belongs to automation', () => {
  assert.equal(RETIREMENT_INACTIVITY_DAYS, 5)
})

async function assess(service: SessionRetirement, f: Awaited<ReturnType<typeof fixture>>) {
  const signal = new AbortController().signal
  const results: string[] = []
  for (const sessionId of await service.candidates(signal)) {
    try {
      const inspection = await service.inspect(sessionId, 'cron:fixture', signal)
      results.push(await service.apply(inspection.token, await f.assess(), 'cron:fixture', signal))
    } catch (error) { results.push(String(error)) }
  }
  return results
}
for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: recent assistant activity does not reset human inactivity; stale proposals blocked`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      const f = await fixture(workspace, store)
      try {
        const snapshot = await f.sessions.retirementSnapshot(id, 5)
        assert.ok(snapshot)
        f.state.lastUserMessageAt = new Date().toISOString()
        assert.equal(await f.sessions.retirementSnapshot(id, 5), null)
        await assert.rejects(f.sessions.retireSession(id, snapshot.fingerprint, 5, { ...receipt, fingerprint: snapshot.fingerprint }, async () => {}), /Stale/)
        f.state.lastUserMessageAt = old
        await store.appendRawEvents(physicalSessionId(f.state), [{ role: 'assistant', content: 'changed', timestamp: old }])
        await assert.rejects(f.sessions.retireSession(id, snapshot.fingerprint, 5, { ...receipt, fingerprint: snapshot.fingerprint }, async () => {}), /Stale/)
      } finally { await f.close() }
    })
  })

  test(`${Store.name}: cold archival removes live state, retains exact history and rejects restore`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      const f = await fixture(workspace, store)
      try {
        const snapshot = (await f.sessions.retirementSnapshot(id, 5))!
        await f.sessions.retireSession(id, snapshot.fingerprint, 5, { ...receipt, fingerprint: snapshot.fingerprint }, async () => {})
        assert.equal(f.sessions.listSessions().some(state => state.sessionId === id), false)
        assert.equal(f.sessions.listRetiredSessions().length, 0, 'Cold archives never join the legacy restore inventory')
        assert.equal(await store.getState(id), null)
        assert.equal((await f.sessions.readSessionState(id))?.retirement?.reason, receipt.reason)
        assert.equal(await store.countSessionLog(physicalSessionId(f.state)), 2)
        assert.equal((await f.sessions.queryConversationArchives()).items.length, 1)
        assert.equal((await f.sessions.getHistory(id)).messages.length, 2)
        await assert.rejects(f.sessions.restoreRetiredSession(id), /immutable/)
        assert.equal(f.sessions.getSessionState(id), null)
        assert.equal((await store.listAllStates())[id], undefined)
      } finally { await f.close() }
    })
  })
}

test('ordinary topic metadata does not imply a protected coordinator or team relationship', () =>
  withTempWorkspace(async workspace => {
    const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')))
    try {
      f.state.sessionKind = 'topic'
      f.state.topic = 'Completed standalone conversation'
      assert.ok(await f.sessions.retirementSnapshot(id, 5))
      f.state.teamParentSessionId = 'web:other'
      assert.equal(await f.sessions.retirementSnapshot(id, 5), null)
    } finally { await f.close() }
  }))

test('active/waiting/recovery/lineage/system/remote sessions and unknown legacy timing are protected', async () => {
  await withTempWorkspace(async workspace => {
    const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')))
    try {
      for (const patch of [
        { executionStatus: 'running' }, { executionStatus: 'waiting' }, { executionStatus: 'pending' },
        { recovery: { id: 'pending', reason: 'interrupted' } }, { initiativeId: 'work' },
        { parentSessionId: 'web:other' }, { teamParentSessionId: 'web:other' }, { lastUserMessageAt: undefined },
        { sessionId: 'system:fixture' },
        { workdir: { version: 2, nodeId: 'remote', workdirId: 'opaque' } },
      ]) {
        const original = structuredClone(f.state)
        Object.assign(f.state, patch)
        assert.equal(await f.sessions.retirementSnapshot(id, 5), null, JSON.stringify(patch))
        for (const key of Object.keys(f.state)) delete (f.state as unknown as Record<string, unknown>)[key]
        Object.assign(f.state, original)
      }
    } finally { await f.close() }
  })
})

test('agent assessment blocks unresolved work; cron gates suppress assessment', async () => {
  await withTempWorkspace(async workspace => {
    let assessed = 0
    const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')), async () => {
      assessed++
      return { ...completed, outcome: 'blocked', reason: 'Unfinished user request' }
    })
    let protectedByCron = true
    const service = new SessionRetirement({ sessions: f.sessions, workspace,
      protected: () => protectedByCron, folderPath: () => undefined })
    try {
      await assess(service, f)
      assert.equal(assessed, 0)
      protectedByCron = false
      const results = await assess(service, f)
      assert.equal(assessed, 1)
      assert.match(results[0] ?? '', /Unfinished user request/)
      assert.equal(f.state.retirement, undefined)
    } finally { await f.close() }
  })
})

test('draft inventory rejects traversal and linked paths; safe copies are verified and never overwritten', async () => {
  await withTempWorkspace(async workspace => {
    const root = sessionWorkspacePath(workspace, id)
    const destination = join(workspace, '..', `${workspace.split(/[\\/]/).at(-1)}-delivery`)
    // This explicitly-created sibling simulates a selected user Folder outside Project Home.
    await mkdir(destination)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'result.txt'), 'valuable output')
    const capture = await spillOutputPreview(workspace, id, 'tool-result-exec', 'x'.repeat(90_000))
    const spillPath = /Full output saved to: (v:output\/[^\n]+)/.exec(capture)?.[1]
    assert(spillPath)
    const output = join(destination, 'result.txt')
    const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')), async () => ({
      ...completed, files: [{ source: 'result.txt', destination: output }],
    }))
    const service = new SessionRetirement({ sessions: f.sessions, workspace,
      protected: () => false, folderPath: () => destination })
    try {
      assert.equal(inside(root, join(root, '..', 'escape')), false)
      assert.equal(inside(root, join(root, 'result.txt')), true)
      for (const name of ['CON.txt', 'result.txt:stream', '../escape', 'trailing.', 'LPT1.md']) assert.equal(safeDeliveryName(name), false)
      await writeFile(output, 'existing file')
      await assess(service, f)
      assert.equal(await readFile(output, 'utf8'), 'existing file')
      assert.equal(f.sessions.getSessionState(id)?.retirement, undefined)
      await rm(output)
      await assess(service, f)
      assert.equal(await readFile(output, 'utf8'), 'valuable output')
      assert.ok((await f.sessions.readSessionState(id))?.retirement)
      assert.equal(await readFile(join(root, 'result.txt'), 'utf8'), 'valuable output')
      assert.equal(await readOutputSpill(workspace, id, spillPath, 1, 3, new AbortController().signal),
        'xxx\n\n[more output: use flag="c" and offset=4 to continue]')
      try {
        await symlink(destination, join(root, 'linked'), 'junction')
        await assert.rejects(inspectDrafts(root), /Linked/)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      }
    } finally { await f.close(); await rm(destination, { recursive: true }) }
  })

})

test('selective knowledge is saved as discoverable wiki, not compaction; API requires authorization', async () => {
    await withTempWorkspace(async workspace => {
      const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')), async () => ({
        ...completed, knowledge: 'preserve',
        knowledgeEntries: [{ name: 'fixture-topic.md', content: '# Fixture topic\n\nA useful verified fact. Source: web:chat-retirement-fixture.' }],
      }))
      const service = new SessionRetirement({ sessions: f.sessions, workspace,
        protected: () => false, folderPath: () => undefined })
      let authorized = false
      const app = new Hono()
      registerRetirementRoutes(app, { sessions: f.sessions, authorize: () => authorized })
      try {
        assert.equal((await app.request('/api/session-retirement')).status, 401)
        assert.equal((await app.request('/api/session-retirement/scan', { method: 'POST' })).status, 401)
        await assess(service, f)
        assert.ok((await f.sessions.readSessionState(id))?.retirement)
        assert.match(await readFile(join(workspace, 'memory', 'retirement', 'fixture-topic.md'), 'utf8'), /useful verified fact/)
        assert.equal((await f.sessions.listHistorySessions()).some(state => state.sessionId === id), false)
        authorized = true
        assert.equal((await app.request('/api/session-retirement/scan', { method: 'POST' })).status, 404)
        const status = await app.request('/api/session-retirement')
        assert.equal(status.status, 200)
        assert.equal((await status.json()).recentlyDeleted.length, 0)
        const archives = await (await app.request('/api/session-archives?limit=1')).json()
        assert.equal(archives.items[0].sessionId, id)
        assert.equal((await app.request('/api/session-retirement/restore', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: id }),
        })).status, 409)
        assert.equal(f.sessions.getSessionState(id), null)
      } finally { await f.close() }
    })
  })

test('a cron/activity change while the agent assesses blocks retirement', async () => {
    await withTempWorkspace(async workspace => {
      let blocked = false
      const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')), async () => {
        blocked = true
        return completed
      })
      const service = new SessionRetirement({ sessions: f.sessions, workspace,
        protected: () => blocked, folderPath: () => undefined })
      try {
        const results = await assess(service, f)
        assert.equal(f.sessions.getSessionState(id)?.retirement, undefined)
        assert.match(results[0] ?? '', /gates changed/)
      } finally { await f.close() }
    })
  })

test('neither human nor automated delivery can reopen an immutable cold archive', async () => {
    await withTempWorkspace(async workspace => {
      const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')))
      try {
        const snapshot = (await f.sessions.retirementSnapshot(id, 5))!
        await f.sessions.retireSession(id, snapshot.fingerprint, 5, { ...receipt, fingerprint: snapshot.fingerprint }, async () => {})
        await assert.rejects(f.sessions.deliver(id, {
          id: 'event', kind: 'message', content: 'automation', policy: 'queue', timestamp: new Date().toISOString(),
          source: { kind: 'event', eventId: 'event', source: 'test', type: 'test' },
        }), /read-only/)
        await assert.rejects(f.sessions.dispatch({
          channel: 'web', chatId: id.slice(4), senderId: 'owner', admin: true,
          messageId: 'human', timestamp: old, content: 'New user request',
        }, llm), /read-only/)
        assert.equal(f.sessions.getSessionState(id), null)
        assert.equal((await f.sessions.readSessionState(id))?.lastUserMessageAt, old)
        assert.equal(await f.sessions.retirementSnapshot(id, 5), null)
        await assert.rejects(f.sessions.prepareCommandSession(id), /cannot be resumed/)
        await assert.rejects(f.sessions.buildSession(id, undefined, { agentType: 'general', mode: 'session' }), /existing session/)
      } finally { await f.close() }
    })
})

test('legacy timing uses human decision events, never synthetic role=user or assistant activity', async () => {
await withTempWorkspace(async workspace => {
  const store = new JsonlSessionStore(join(workspace, 'sessions'))
  const f = await fixture(workspace, store)
  try {
    delete f.state.lastUserMessageAt
    assert.equal(await f.sessions.retirementSnapshot(id, 5), null)
    await store.appendRawEvents(physicalSessionId(f.state), [
      { decision_input: { id: 'human-old', text: 'task', at: old } },
      { role: 'user', content: 'system event', timestamp: new Date().toISOString() },
    ])
    assert.ok(await f.sessions.retirementSnapshot(id, 5))
    await store.appendRawEvents(physicalSessionId(f.state), [{
      decision_input: { id: 'human-recent', text: 'new task', at: new Date().toISOString() },
    }])
    assert.equal(await f.sessions.retirementSnapshot(id, 5), null)
  } finally { await f.close() }
})
})

test('inspection tokens are single-use, execution-owned and revoked by cancellation; stale evidence fails closed', async () => {
  await withTempWorkspace(async workspace => {
    const f = await fixture(workspace, new JsonlSessionStore(join(workspace, 'sessions')))
    const service = new SessionRetirement({ sessions: f.sessions, workspace, protected: () => false, folderPath: () => undefined })
    try {
      const controller = new AbortController()
      const inspected = await service.inspect(id, 'cron:owner', controller.signal)
      await assert.rejects(service.apply(inspected.token, completed, 'cron:other', controller.signal), /another execution/)
      controller.abort()
      await assert.rejects(service.apply(inspected.token, completed, 'cron:owner', new AbortController().signal), /missing/)
      const signal = new AbortController().signal
      const next = await service.inspect(id, 'cron:owner', signal)
      f.state.lastUserMessageAt = new Date().toISOString()
      await assert.rejects(service.apply(next.token, completed, 'cron:owner', signal), /stale/)
      await assert.rejects(service.apply(next.token, completed, 'cron:owner', signal), /missing/)
      assert.equal(f.state.retirement, undefined)
    } finally { await f.close() }
  })
})

test('continuation must name an existing durable same-Project session explicitly present in source history', async () => {
await withTempWorkspace(async workspace => {
  const store = new JsonlSessionStore(join(workspace, 'sessions'))
  const target = 'web:chat-continuation'
  const f = await fixture(workspace, store, async () => ({
    ...completed, outcome: 'continued', continuationSessionId: target,
  }))
  const service = new SessionRetirement({ sessions: f.sessions, workspace,
    protected: () => false, folderPath: () => undefined })
  try {
    const results = await assess(service, f)
    assert.equal(f.sessions.getSessionState(id)?.retirement, undefined)
    assert.match(results[0] ?? '', /Unverified continuation/)
    await f.sessions.buildSession(target, undefined, { agentType: 'general', mode: 'session' })
    await store.appendRawEvents(physicalSessionId(f.sessions.getSessionState(target)!), [{
      role: 'user', content: `Continue the remaining task from ${id}. Context: fixture task.`, timestamp: old,
    }])
    await store.appendRawEvents(physicalSessionId(f.state), [{
      role: 'assistant', content: `The remaining work explicitly continues in ${target}.`, timestamp: old,
    }])
    await assess(service, f)
    assert.ok((await f.sessions.readSessionState(id))?.retirement)
    assert.ok(f.sessions.getSessionState(target))
  } finally { await f.close() }
})
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const mode of ['zero', 'selective', 'duplicate', 'stale', 'unsafe'] as const) {
    test(`${Store.name}: ${mode} exports retain intermediate drafts and enforce delivery gates`, async () => {
      await withTempWorkspace(async workspace => {
        const root = sessionWorkspacePath(workspace, id)
        const destination = `${workspace}-delivery`
        await mkdir(destination)
        await mkdir(root, { recursive: true })
        await writeFile(join(root, 'draft.txt'), 'intermediate')
        await writeFile(join(root, 'final.txt'), 'requested final')
        const output = join(destination, 'final.txt')
        const f = await fixture(workspace, new Store(join(workspace, 'sessions')))
        const service = new SessionRetirement({ sessions: f.sessions, workspace,
          protected: () => false, folderPath: () => destination })
        try {
          const signal = new AbortController().signal
          const inspected = await service.inspect(id, 'cron:fixture', signal)
          const file = { source: 'final.txt', destination: output }
          const files = mode === 'zero' || mode === 'stale' ? [] : mode === 'duplicate'
            ? [file, { ...file, destination: join(destination, 'another.txt') }]
            : mode === 'unsafe' ? [{ ...file, destination: join(destination, '..', 'escape.txt') }] : [file]
          if (mode === 'stale') await writeFile(join(root, 'draft.txt'), 'changed intermediate')
          const apply = service.apply(inspected.token, { ...completed, files }, 'cron:fixture', signal)
          if (mode === 'duplicate' || mode === 'stale' || mode === 'unsafe') {
            await assert.rejects(apply, mode === 'duplicate' ? /Duplicate delivery source/ : mode === 'stale' ? /Draft inventory changed/ : /Unsafe delivery path/)
            assert.equal(f.state.retirement, undefined)
            await assert.rejects(readFile(output), { code: 'ENOENT' })
          } else {
            assert.match(await apply, /immutable/)
            assert.ok((await f.sessions.readSessionState(id))?.retirement)
            if (mode === 'selective') assert.equal(await readFile(output, 'utf8'), 'requested final')
            else await assert.rejects(readFile(output), { code: 'ENOENT' })
          }
          assert.equal(await readFile(join(root, 'draft.txt'), 'utf8'), mode === 'stale' ? 'changed intermediate' : 'intermediate')
          assert.equal(await readFile(join(root, 'final.txt'), 'utf8'), 'requested final')
        } finally { await f.close(); await rm(destination, { recursive: true }) }
      })
    })
  }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: archive API is authorized, paginated and reads bounded raw ranges without live hydration`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      const f = await fixture(workspace, store)
      const snapshot = (await f.sessions.retirementSnapshot(id, 5))!
      let authorized = false
      const app = new Hono()
      registerRetirementRoutes(app, { sessions: f.sessions, authorize: () => authorized })
      try {
        await f.sessions.retireSession(id, snapshot.fingerprint, 5, { ...receipt, fingerprint: snapshot.fingerprint }, async () => {})
        const path = `/api/session-archives/${encodeURIComponent(id)}`
        assert.equal((await app.request('/api/session-archives')).status, 401)
        assert.equal((await app.request(path)).status, 401)
        assert.equal((await app.request(`${path}/records`)).status, 401)
        authorized = true
        const list = await (await app.request('/api/session-archives?limit=1')).json()
        assert.equal(list.items.length, 1)
        assert.equal(list.items[0].sessionId, id)
        assert.equal(list.items[0].config, undefined, 'Directory summaries never contain full state')
        const detail = await (await app.request(path)).json()
        assert.equal(detail.state.sessionId, id)
        assert.equal(detail.readOnly, true)
        const rawRange = store.readArchivedLogRange!.bind(store)
        let ranges = 0
        store.readArchivedLogRange = async (...args) => { ranges++; return rawRange(...args) }
        store.readSessionLog = async function* () { throw new Error('Archive API must not scan the log') }
        const result = await app.request(`${path}/records?segmentIndex=0&offset=1&limit=1`)
        assert.equal(result.status, 200)
        const page = await result.json()
        assert.equal(page.total, 2)
        assert.equal(page.records.length, 1)
        assert.equal(page.records[0].content, 'Finished')
        assert.equal(ranges, 1)
        assert.equal(f.sessions.getSessionState(id), null)
        assert.equal((await f.sessions.listSummaryStates()).some(state => state.sessionId === id), false)
        assert.equal((await app.request(`${path}/records?segmentIndex=1`)).status, 404)
        for (const suffix of ['?limit=0', '?limit=1001', '?offset=-1', '?offset=1e2', '?segmentIndex=NaN']) {
          assert.equal((await app.request(`${path}/records${suffix}`)).status, 400, suffix)
        }
        assert.equal((await app.request('/api/session-archives?limit=201')).status, 400)
        assert.equal((await app.request('/api/session-archives?cursor=not-valid-json')).status, 400)
        assert.equal((await app.request('/api/session-archives/web%3Achat-missing')).status, 404)
        assert.equal((await app.request(`${path}/restore`, { method: 'POST' })).status, 404)
      } finally { await f.close() }
    })
  })
}
