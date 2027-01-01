import assert from 'node:assert/strict'
import test from 'node:test'
import { benchmarkTaskReporting } from './benchmark-task-reporting.ts'

test('replays and settles distinct runs with deterministic enumeration counts independent of timing repeats', async () => {
  const first = await benchmarkTaskReporting(32, 4, 0, 1)
  const repeated = await benchmarkTaskReporting(32, 4, 1, 2)
  assert.equal(first.tasksPerPhase, 4)
  assert.equal(first.reviewPairs, 1)
  assert.deepEqual(first.enumerations, repeated.enumerations)
  assert.deepEqual(first.enumerations, { restart: 1, live: 0, liveSync: 0, liveAsync: 0 })
  assert(repeated.restartMedianMs >= 0 && repeated.liveBatchMedianMs >= 0)
  assert.equal(repeated.liveMsPerTask, repeated.liveBatchMedianMs / 4)
  await assert.rejects(benchmarkTaskReporting(10, 4, 0, 1), /at least 11 sessions/)
})
