import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taskFixture } from '../testing/task-coordinator.ts'

test('only the current independent reviewer can decide; settlement applies once after its run', async () => {
  const { tasks, owner, id, worker, events, deliveries, fact } = taskFixture()
  await tasks.reportCompletion(fact())
  const first = deliveries[0]!.id
  await assert.rejects(tasks.reviewTask(owner, id, 1, 'pass', ''), /authority/)
  await assert.rejects(tasks.reviewTask(id, id, 1, 'pass', ''), /authority/)
  await tasks.reviewTask(first, id, 1, 'changes_requested', 'Fix totals')
  assert.equal(deliveries.length, 1)
  await tasks.reportCompletion(fact(first))
  assert.equal(worker.task!.workflow!.reviewerSessionId, undefined)
  assert.equal(deliveries[1]!.id, id)
  assert.ok(tasks.isRunInput(deliveries[1]!.input))
  assert.ok(!tasks.isRunInput(structuredClone(deliveries[1]!.input)))
  worker.task = { ...worker.task!, status: 'working', activeRunId: 'second' }
  await tasks.reportCompletion(fact()) // stale worker receipt
  await tasks.reportCompletion(fact(id, 'second'))
  const second = deliveries[2]!.id
  assert.notEqual(first, second)
  await tasks.reportCompletion(fact(first))
  await assert.rejects(tasks.reviewTask(first, id, 2, 'pass', ''), /authority/)
  await assert.rejects(tasks.reviewTask(second, id, 1, 'pass', ''), /Stale/)
  await tasks.reviewTask(second, id, 2, 'pass', 'verified')
  await assert.rejects(tasks.reviewTask(second, id, 2, 'pass', ''), /duplicate/)
  assert.equal(events.length, 0)
  const report = tasks.reportCompletion(fact(second))
  assert.equal(tasks.reportCompletion(fact(second)), report)
  await report
  await tasks.reportCompletion(fact(second))
  assert.equal(tasks.busy, false)
  assert.equal(worker.task!.status, 'closed')
  assert.equal(worker.task!.reviewReceipt?.runId, 'second')
  assert.deepEqual(events.map(e => e.type), ['subagent-complete'])
})

test('a reversible deletion preflight on the worker does not lose its sibling reviewer receipt', async () => {
  const { tasks, host, id, worker, deliveries, fact, events } = taskFixture()
  await tasks.reportCompletion(fact())
  const reviewer = deliveries[0]!.id
  await tasks.reviewTask(reviewer, id, 1, 'pass', '')
  host.deleting = key => key === id
  await tasks.reportCompletion(fact(reviewer))
  host.deleting = () => false
  assert.equal(worker.task!.workflow!.terminal, 'passed')
  assert.deepEqual(events.map(e => e.type), ['subagent-complete'])
})

test('recovery indexes even terminal bindings before reading any receipts; grants alone do not route', async () => {
  const { tasks, worker, owner, states, deliveries, host, events, fact } = taskFixture()
  await tasks.reportCompletion(fact())
  const reviewer = deliveries[0]!.id
  const row = states[reviewer]!
  Object.assign(row, { lastActivityAt: '2026-01-01', reportTo: owner, executionStatus: 'cancelled' })
  worker.lastActivityAt = row.lastActivityAt
  let reads = 0
  host.store.readSessionLog = async function* () { reads++ }
  const recover = () => tasks.recover([row, worker], () => undefined)
  await recover()
  assert.equal(worker.task!.workflow!.terminal, 'failed')
  assert.match(worker.task!.workflow!.failure!, /interrupted/)
  await recover()
  await tasks.reportCompletion(fact(reviewer))
  assert.equal(reads, 0)
  assert.equal(deliveries.length, 1)
  assert.deepEqual(events.map(e => e.type), ['subagent-failed'])
  worker.task = { ...worker.task!, workflow: undefined }
  worker.completionReported = true
  assert.equal(worker.task.reviewerSessionId, reviewer)
  await recover()
  assert.equal(reads, 1)
  assert.equal(events.at(-1)?.type, 'subagent-cancelled')
})

test('a failed reviewer assignment is not published or routed; no natural-language pass', async () => {
  const { host, tasks, states, worker, events, deliveries, fact, owner } = taskFixture()
  host.store.saveState = async (_, row) => {
    if (row.task?.workflow?.reviewerSessionId) throw new Error('save failed')
  }
  await tasks.reportCompletion(fact())
  assert.equal(deliveries.length, 0)
  assert.equal(worker.task!.workflow!.reviewerSessionId, undefined)
  assert.match(worker.task!.workflow!.failure!, /save failed/)
  const reviewer = Object.values(states).find(s => s.sessionId.startsWith('virtual:review-'))!
  reviewer.reportTo = owner
  await tasks.reportCompletion(fact(reviewer.sessionId))
  assert.deepEqual(events.map(e => e.type), ['subagent-failed', 'subagent-complete'])

  const f = taskFixture()
  await f.tasks.reportCompletion(f.fact())
  await f.tasks.reportCompletion({ ...f.fact(f.deliveries[0]!.id), content: 'PASS' })
  assert.match(f.worker.task!.workflow!.failure!, /without a structured verdict/)
})

test('a failed worker retries only at the settled version; next run cannot inherit the failed verdict', async () => {
  const { worker, tasks, id, owner, fact, deliveries } = taskFixture()
  worker.executionStatus = 'failed'
  await tasks.reportCompletion({ ...fact(), status: 'failed', error: 'provider stopped' })
  const { version } = await tasks.taskAction(owner, id, 'read')
  await assert.rejects(tasks.taskAction(id, id, 'retry', version), /creator/)
  await assert.rejects(tasks.taskAction(owner, id, 'retry', version - 1), /version conflict/)
  const retry = await tasks.taskAction(owner, id, 'retry', version)
  assert.equal(retry.workflow!.terminal, undefined)
  assert.equal(retry.workflow!.delivered, undefined)
  assert.equal(worker.executionStatus, 'pending')
  assert.equal(deliveries.length, 1)
  assert.ok(tasks.isRunInput(deliveries[0]!.input))
})

test('pending local task publishes the new run only after persistence succeeds', async () => {
  const { tasks, worker, owner, id, host } = taskFixture('parent')
  delete worker.task
  worker.executionStatus = 'pending'
  tasks.initialize(worker)
  assert.equal(Object.hasOwn(worker, 'task'), false)
  tasks.initialize(worker, owner)
  await tasks.configureTaskReview(id, 'check', { mode: 'parent', criteria: 'verified', maxRounds: 2 })
  const before = host.state(id)!.task!
  assert.equal(before.version, 0)
  assert.equal(before.creatorSessionId, owner)
  assert.equal(before.workerSessionId, id)
  host.store.saveState = async () => { throw new Error('disk full') }
  await assert.rejects(tasks.startRun(worker), /disk full/)
  assert.equal(worker.task, before)
  assert.equal(before.activeRunId, undefined)
  host.store.saveState = async (key, snapshot) => {
    assert.equal(key, id)
    assert.equal(worker.task, before)
    assert.ok(snapshot.task!.activeRunId)
    assert.equal(snapshot.task!.version, 1)
    assert.deepEqual(snapshot.task!.workflow, before.workflow)
    assert.deepEqual(snapshot.task!.reportedRunIds, [])
  }
  await tasks.startRun(worker)
  assert.ok(host.state(id)!.task!.activeRunId)
  assert.equal(worker.executionStatus, 'pending')
})
