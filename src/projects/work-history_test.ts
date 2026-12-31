import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import { projectWorkPlugin } from './work-routes.ts'
import { InitiativeStore } from '../initiatives/store.ts'
import { WorkAlignment } from '../sessions/work-alignment.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { withTempWorkspace } from '../testing/workspace.ts'

test('legacy session history checks authorization before looking up a session', async () => {
  const lookups: string[] = []
  const sessions = {
    getSessionState(id: string) {
      lookups.push(id)
      return id === 'fixture' ? { sessionId: id, segmentIndex: 22 } : null
    },
  } as unknown as SessionManager
  const app = new Hono()
  projectWorkPlugin(sessions, request => request.headers.has('x-test-owner'))(app)
  const path = '/api/work-history?sessionId=fixture'
  assert.equal((await app.request(path)).status, 401)
  assert.deepEqual(lookups, [])
  const headers = { 'x-test-owner': 'yes' }
  assert.equal((await app.request('/api/work-history?sessionId=missing', { headers })).status, 404)
  const response = await app.request(path, { headers })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(lookups, ['missing', 'fixture'])
})

test('Work history requires authorization and explicit expansion of a Project-owned key', async () => {
  await withTempWorkspace(async home => {
    const store = new InitiativeStore(home)
    try {
      const alignment = new WorkAlignment(store, {
        state: sessionId => ({ sessionId, segmentIndex: 0, mode: 'session' }),
        changed: async () => {},
      })
      const key = `work:${crypto.randomUUID()}`
      store.saveWork({
        key, revision: 1, sequence: 1, title: 'Fixture', definition: 'Inspect this Work',
        origin: 'agent_interpretation', changedBy: 'web:owner', changedAt: new Date().toISOString(),
        manager: 'web:owner', assignee: 'web:owner', assignmentRevision: 1, status: 'pending',
        kind: 'task', summary: '', dependencies: [], artifacts: [], basis: [],
      }, 0, 'web:owner', 'created')
      const sessions = { alignment } as SessionManager
      const denied = new Hono()
      projectWorkPlugin(sessions, () => false)(denied)
      const path = `/api/work/${encodeURIComponent(key)}`
      assert.equal((await denied.request(`${path}?history=1`)).status, 401)
      const app = new Hono()
      projectWorkPlugin(sessions, () => true)(app)
      assert.equal((await app.request(`/api/work/work:${crypto.randomUUID()}?history=1`)).status, 404)
      const brief = await (await app.request(path)).json()
      assert.deepEqual(brief.records[0].history, [])
      const response = await app.request(`${path}?history=1`)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const result = await response.json()
      assert.equal(result.selected, key)
      assert.equal(result.records.length, 1)
      assert.equal(result.records[0].key, key)
      assert.equal(result.records[0].history.length, 1)
      assert.deepEqual(result.records[0].history, store.workHistory(key))
    } finally { store.close() }
  })
})
