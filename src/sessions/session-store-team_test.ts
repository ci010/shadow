import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { Tools } from '../tools/registry.ts'
import { createSessionInventoryReader, sessionsApiPlugin } from './routes.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState } from './session-store.ts'

const leader = 'web:chat-leader'
const member = 'web:chat-member'
const legacy = 'web:chat-legacy'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: team membership survives restart without exposing internal state or promoting legacy topics`, async () => withTempWorkspace(async root => {
    const path = join(root, 'sessions')
    const initial = new Store(path)
    await initial.init()
    const state: SessionState = { sessionId: member, mode: 'session', name: 'Member', focus: 'Check totals', segmentIndex: 0,
      createdBySessionId: leader, teamParentSessionId: leader, team: { queue: [], history: [{
        taskId: `team:${'a'.repeat(64)}`, creatorSessionId: leader, workerSessionId: member,
        status: 'cancelled', version: 2, revision: 0, submissions: [], reportedRunIds: [],
        workflow: { mode: 'parent', maxRounds: 1, assignment: 'internal assignment', criteria: '', terminal: 'failed' },
      }] } }
    try {
      await initial.saveState(leader, { sessionId: leader, mode: 'session', name: 'Leader', segmentIndex: 0 })
      await initial.saveState(legacy, { sessionId: legacy, mode: 'session', name: 'Legacy', segmentIndex: 0, createdBySessionId: leader })
      await initial.saveState(member, state)
      for (const invalid of ['', ' ', ' web:bad', 'a'.repeat(1025)]) {
        await assert.rejects(initial.saveState(member, { ...state, teamParentSessionId: invalid }), /Invalid team parent/)
      }
      await assert.rejects(initial.saveState(member, { ...state, teamParentSessionId: legacy }), /does not belong/)
      await assert.rejects(initial.saveState(member, { ...state, teamParentSessionId: member }), /Invalid team parent/)
      await assert.rejects(initial.saveState(member, { ...state, team: null } as unknown as SessionState))
    } finally { initial.close() }
    const store = new Store(path)
    await store.init()
    const manager = new SessionManager({ workspace: root, store, bus: new Bus(), tools: new Tools(root),
      agentTypes: { resolve: (name: string) => ({ name, description: '', prompt: '', source: 'builtin', defaultMode: 'session' }) },
      getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
      events: { emit: async () => {} },
    } as unknown as SessionManagerDeps)
    try {
      await manager.start()
      const check = (rows: Array<{ sessionId: string; teamParentSessionId?: unknown; focus?: unknown; mode?: unknown }>) => {
        assert.ok(rows.some(row => row.sessionId === leader))
        const row = rows.find(row => row.sessionId === member)
        assert.equal(row?.teamParentSessionId, leader)
        assert.equal(row?.mode, 'session')
        assert.equal(row?.focus, 'Check totals')
        assert.equal(rows.find(row => row.sessionId === legacy)?.teamParentSessionId, undefined)
        assert.ok(rows.every(row => !Object.hasOwn(row, 'team')))
      }
      assert.deepEqual((await store.getState(member))?.team, state.team)
      assert.deepEqual(manager.getSessionState(member)?.team, state.team)
      assert.equal(manager.getSessionState(legacy)?.teamParentSessionId, undefined)
      assert.equal(manager.canSendSessionMessage(leader, member), true)
      assert.equal(manager.canSendSessionMessage(member, leader), true)
      assert.equal(manager.canSendSessionMessage(legacy, leader), true)
      for (const [from, to] of [[legacy, member], [member, legacy]]) {
        assert.equal(manager.canSendSessionMessage(from, to), false)
        assert.throws(() => manager.assertCanScheduleSession(from, to), /does not accept/)
        await assert.rejects(manager.deliver(to, { kind: 'message', id: crypto.randomUUID(), timestamp: new Date().toISOString(),
          source: { kind: 'session', sessionId: from }, policy: 'silent', content: 'side channel' }), /direct coordinator/)
      }
      const summaries = await store.listSessions()
      assert.equal(summaries.find(row => row.sessionId === member)?.teamParentSessionId, leader)
      assert.ok(summaries.every(row => !Object.hasOwn(row, 'team')))
      const app = new Hono()
      sessionsApiPlugin(manager)(app)
      check((await (await app.request('/api/sessions')).json()).sessions)
      const read = createSessionInventoryReader(manager)
      for (const scope of ['navigation', 'full']) {
        check((await read(true, scope)).sessions)
        check((await (await app.request(`/api/sessions/summary?scope=${scope}`)).json()).sessions)
      }
      check((await read(false)).sessions)
      for (const view of ['heading', 'full']) {
        const response = await app.request(`/api/sessions/${member}/details?view=${view}`)
        assert.equal(response.status, 200)
        const details = await response.json()
        assert.equal(details.teamParentSessionId, leader)
        assert.ok(!Object.hasOwn(details, 'team'))
      }
    } finally { await manager.stop(); store.close() }
  }))
}
