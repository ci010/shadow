import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventToInput } from '../events/service.ts'
import type { SystemEvent } from '../events/types.ts'
import type { SessionMessageInput } from './input.ts'
import { Session } from './session.ts'
import { SessionManager } from './session-manager.ts'
import type { TaskRecord } from './task-record.ts'

function fixture() {
  const parent = 'web:owner'
  const id = 'virtual:worker'
  const worker = { sessionId: id, segmentIndex: 0, task: {
    creatorSessionId: parent, workerSessionId: id, status: 'in_review', revision: 1,
    version: 2, activeRunId: 'run', reportedRunIds: [],
    submissions: [{ revision: 1, runId: 'run', artifactRef: 'ref' }],
    workflow: { mode: 'parent', maxRounds: 3, assignment: 'check', criteria: '',
      submission: { revision: 1, artifactRef: 'ref', content: 'result' } },
  } as TaskRecord }
  const queue: SessionMessageInput[] = []
  const manager = Object.create(SessionManager.prototype) as SessionManager
  Object.assign(manager, { sessionStates: { [id]: worker },
    deps: { store: { saveState: async () => {} }, events: { emit: (event: SystemEvent) => queue.push(eventToInput(event, { urgency: 'queue' })) } } })
  const session = Object.create(Session.prototype) as Session
  function consume(input: SessionMessageInput, target = parent) {
    session.redundantTaskNotice = msg => manager['redundantTaskNotice'](target, msg)
    return session['prepareQueuedInput'](input)
  }
  return { manager, worker, queue, consume }
}

test('parent decides before dequeue: publish both events but start neither turn', async () => {
  const { manager, worker, queue, consume } = fixture()
  await manager['emitReviewOutcome'](worker, 'review', 'please review')
  const request = queue[0]!
  assert.equal(await consume(request), request)
  worker.task.workflow!.decision = { revision: 1, outcome: 'pass', content: '' }
  assert.equal(await consume(request), null)
  await manager['advanceTaskReview'](worker)
  assert.equal(queue.length, 2)
  const complete = queue[1]!
  assert.equal(await consume(request), null)
  assert.equal(await consume(complete), null)
  assert.equal(await consume(complete, 'web:report'), complete)
  assert.ok(await consume({ ...complete, content: 'new evidence' }))
  worker.task.workflow!.mode = 'agent'
  assert.equal(await consume(complete), complete)
})

test('changes invalidate old request even before resubmission; new request and failure survive', async () => {
  const { manager, worker, queue, consume } = fixture()
  await manager['emitReviewOutcome'](worker, 'review', 'first')
  worker.task = { ...worker.task, status: 'working' }
  assert.equal(await consume(queue[0]!), null)
  worker.task = { ...worker.task, status: 'in_review', revision: 2 }
  await manager['emitReviewOutcome'](worker, 'review', 'second')
  assert.equal(await consume(queue[0]!), null)
  assert.equal(await consume(queue[1]!), queue[1])
  await manager['failTaskReview'](worker, 'blocked')
  assert.equal(await consume(queue[1]!), null)
  assert.equal(await consume(queue[2]!), queue[2])
})
