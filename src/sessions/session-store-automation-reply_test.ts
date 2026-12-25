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

const sessionId = 'web:chat-reply'
const automationReplyTo = 'cron:run-1'
const legacy = 'web:chat-legacy'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: direct automation reply origin survives restart and HTTP/realtime navigation`, async () => withTempWorkspace(async root => {
    const store = new Store(join(root, 'sessions'))
    await store.init()
    const open = () => new SessionManager({ workspace: root, store, bus: new Bus(), tools: new Tools(root),
      agentTypes: { resolve: (name: string) => ({ name, description: '', prompt: '', source: 'builtin', defaultMode: 'session' }) },
      getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
      events: { emit: async () => {} },
    } as unknown as SessionManagerDeps)
    let manager = open()
    try {
      await store.saveState(legacy, { sessionId: legacy, segmentIndex: 0, name: 'Legacy' })
      await manager.start()
      for (const invalid of ['', 'cron:', 'cron: ', 'cron:run/1', 'web:chat-x', 'cron:' + 'a'.repeat(1024)]) {
        await assert.rejects(manager.buildSession(sessionId, undefined, { automationReplyTo: invalid }), /Invalid automation reply/)
      }
      await assert.rejects(manager.buildSession('web:other', undefined, { automationReplyTo }), /Invalid automation reply/)
      await assert.rejects(manager.buildSession(sessionId, { id: legacy }, { automationReplyTo }), /Invalid automation reply/)
      await manager.buildSession(sessionId, undefined, { automationReplyTo, name: 'Discuss' })
      const state = (await store.getState(sessionId))!
      assert.equal(state.automationReplyTo, automationReplyTo)
      await assert.rejects(store.saveState(sessionId, { ...state, mode: 'task' }), /Invalid automation reply/)
      await assert.rejects(store.saveState(sessionId, { ...state, automation: {
        jobId: 'a', name: 'A', contextMode: 'fresh', runId: 'r', startedAt: new Date().toISOString(),
      } }), /Invalid automation reply/)
      await manager.stop()
      manager = open()
      await manager.start()
      const check = (rows: Array<{ sessionId: string; automationReplyTo?: string }>) => {
        assert.equal(rows.find(row => row.sessionId === sessionId)?.automationReplyTo, automationReplyTo)
        assert.equal(Object.hasOwn(rows.find(row => row.sessionId === legacy)!, 'automationReplyTo'), false)
      }
      check(manager.listSessions())
      const app = new Hono()
      sessionsApiPlugin(manager)(app)
      const read = createSessionInventoryReader(manager)
      for (const scope of ['navigation', 'full']) {
        check((await read(true, scope)).sessions)
        check((await (await app.request(`/api/sessions/summary?scope=${scope}`)).json()).sessions)
      }
    } finally { await manager.stop(); store.close() }
  }))
}
