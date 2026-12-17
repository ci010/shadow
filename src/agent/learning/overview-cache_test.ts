import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { AutomationEfficiencyIndex, observeLearning } from '../../cron/efficiency.ts'
import { createSessionsHandler } from '../../vfs/mounts.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { LearningRuntime } from './pipelines.ts'
import { ReflectionOverviewCache } from './overview-cache.ts'
import { fakeSessions } from './test-fixtures.ts'

test('reflection pages reuse one overview only for the bound actor, source version, view and run', async () => withTempWorkspace(async home => {
  const f = fakeSessions(home, [{ sessionId: 'source', segmentIndex: 0, total: 3 }])
  const state = f.records.get('source')!, physical = physicalSessionId(state)
  const cache = new ReflectionOverviewCache(f.sessions, 'a')
  const vfs = createSessionsHandler(f.sessions, undefined, undefined, cache)
  const runtime = new LearningRuntime(f.sessions, 'a')
  const db = new DatabaseSync(':memory:')
  const stats = new AutomationEfficiencyIndex(db, () => 100)
  const get = f.sessions.getHistory.bind(f.sessions)
  let reads = 0
  f.sessions.getHistory = async (session, query) => {
    if (session === physical) { reads++; return get('source', query) }
    return get(session, query)
  }
  let actor = ''
  const page = (sessionId: string, view = 'overview') => vfs.read(`${physical}/${view}`,
    { sessionId, projectId: 'a', signal: new AbortController().signal } as ExecutionContext)
  f.onRun(async id => {
    actor = id
    const first = await page(id)
    assert.match(first, /hello/)
    assert.equal(await page(id), first)
    assert.equal(reads, 1)
    await page('other'); await page(id, 'full')
    assert.equal(reads, 3)
    state.lastActivityAt = new Date().toISOString()
    await page(id)
    assert.equal(reads, 4)
    state.parentSessionId = 'new-parent'
    await page(id)
    assert.equal(reads, 5)
    delete state.parentSessionId
    runtime.ledger.propose(runtime.ledger.batchFor(id)!.id, 'no_change', 'reviewed')
  })
  try {
    await observeLearning(stats, runtime, ['reflector', new AbortController().signal], cache)
    await page(actor)
    assert.equal(reads, 6)
    const summary = stats.summary('learning:reflector', 0, 101)!
    assert.equal(summary.stops.completed, 1)
    assert.equal(summary.admitted, 1)
    assert.equal(summary.scans.selectedMessages, 3)
  } finally { db.close() }
}))
