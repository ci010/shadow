import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { FolderError } from '../folders/registry.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SessionReadThrough } from './read-through.ts'
import { createSessionInventoryReader, sessionsApiPlugin } from './routes.ts'
import { SessionManager } from './session-manager.ts'
import type { SessionState } from './session-store.ts'

const first = '2026-01-01T00:00:00.000Z'
const second = '2026-01-01T00:00:00.001Z'
const sessionId = 'web:chat-1'

test('owner progress is monotone across independent writers, restart and project boundaries', async () => withTempWorkspace(async home => {
  const state = { sessionId, finalReplyTimes: [first, second] }
  const path = join(home, 'one.sqlite')
  const events: string[] = []
  const open = (file = path) => new SessionReadThrough(file, id => events.push(id))
  const main = open(), peer = open(), other = open(join(home, 'two.sqlite'))
  try {
    assert.equal(main.advance(state, first), first)
    assert.equal(main.snapshot().get(sessionId), first)
    assert.equal(peer.advance(state, second), second)
    assert.equal(main.advance(state, first), second)
    assert.equal(main.advance(state, second), second)
    assert.equal(main.snapshot().get(sessionId), second)
    assert.equal(other.snapshot().size, 0)
    assert.deepEqual(events, [sessionId, sessionId])
  } finally { main.close(); peer.close(); other.close() }
  const reopened = open()
  try { assert.equal(reopened.snapshot().get(sessionId), second) } finally { reopened.close() }
}))

test('historical owner read-through checks access and exact replies, updates HTTP and realtime cached summaries', async () => {
  const state: SessionState = { sessionId, projectId: 'p', segmentIndex: 1, topic: 'Topic' }
  let denied = false
  const manager = {
    projectId: 'p', inputs: new Map(),
    readSessionState: async (id: string) => id === sessionId ? state : null,
    assertHistoricalFolderAccess: async () => { if (denied) throw new FolderError('folder_unavailable', 'Unavailable', 409) },
    listSummaryStates: async () => [state],
    listHistorySessions: async () => [SessionManager.prototype.historySessionSummary(state)],
    historySessionSummary: SessionManager.prototype.historySessionSummary,
    getSessionInferenceDefaults: () => ({}),
  } as unknown as SessionManager
  const events: string[] = []
  const readProgress = new SessionReadThrough(':memory:', id => events.push(id))
  const project = createSessionInventoryReader(manager, { readProgress })
  const app = new Hono()
  sessionsApiPlugin(manager, { readProgress, authorizeOwnerDecision: request => request.headers.has('owner') })(app)
  const post = (readThrough: unknown, owner = true, id = sessionId) => app.request(`/api/sessions/${encodeURIComponent(id)}/read-through`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(owner ? { owner: 'yes' } : {}) }, body: JSON.stringify({ readThrough }),
  })
  try {
    assert.equal((await post(first)).status, 400) // legacy state
    state.finalReplyTimes = [first, second]
    assert.equal((await post(first, false)).status, 401)
    assert.equal((await post(first, true, 'missing')).status, 404)
    denied = true
    assert.equal((await post(first)).status, 409)
    denied = false
    for (const bad of [null, 1, 'bad', '2026-01-01T00:00:00.002Z']) assert.equal((await post(bad)).status, 400)
    assert.deepEqual(events, [])
    const before = await app.request('/api/sessions/summary')
    assert.equal((await before.json()).sessions[0].readThrough, undefined)
    assert.equal((await project()).sessions[0]!.readThrough, undefined)
    const results = await Promise.all([post(second), post(first)])
    assert.deepEqual(await results[0]!.json(), { readThrough: second })
    assert.deepEqual(await (await post(first)).json(), { readThrough: second })
    assert.equal(events.at(-1), sessionId)
    assert.equal('readThrough' in state, false)
    assert.equal((await project()).sessions[0]!.readThrough, second)
    for (const path of ['summary', 'summary?scope=navigation', 'graph']) {
      const response = await app.request(`/api/sessions/${path}`, { headers: { 'if-none-match': before.headers.get('etag')! } })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).sessions[0].readThrough, second)
    }
  } finally { readProgress.close() }
})

test('fresh receipts require the exact published result of a settled run, not just any indexed reply', () => {
  const events: string[] = []
  const progress = new SessionReadThrough(':memory:', id => events.push(id))
  const run: SessionState = { sessionId: 'cron:run', segmentIndex: 0, mode: 'task', executionStatus: 'failed',
    statePersistence: { version: 1, kind: 'fresh-automation', jobId: 'daily' }, automationCallerSettled: true,
    automation: { jobId: 'daily', name: 'Daily', runId: 'run', contextMode: 'fresh', startedAt: first,
      config: { source: 'cron', schedule: 'daily' }, attentionAt: second } }
  try {
    assert.equal(progress.advance({ ...run, finalReplyTimes: [first] }, first), undefined)
    assert.equal(progress.advance({ ...run, automationCallerSettled: false }, second), undefined)
    assert.equal(progress.advance({ ...run, executionStatus: 'cancelled' }, second), undefined)
    assert.equal(progress.advance({ ...run, executionStatus: 'running' }, second), undefined)
    assert.equal(progress.advance({ ...run, parentSessionId: sessionId }, second), undefined)
    assert.deepEqual(events, [])
    assert.equal(progress.advance(run, second), second)
    assert.equal(progress.advance({ ...run, sessionId: 'cron:timeout', executionStatus: 'cancelled',
      automation: { ...run.automation!, attentionFailure: 'timeout' } }, second), second)
    assert.deepEqual(events, ['cron:run', 'cron:timeout'])
  } finally { progress.close() }
})
