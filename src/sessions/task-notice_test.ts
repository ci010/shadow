import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventToInput } from '../events/service.ts'
import { taskFixture } from '../testing/task-coordinator.ts'
import type { SessionMessageInput } from './input.ts'
import { Session } from './session.ts'

async function fixture() {
  const f = taskFixture('parent')
  const session = Object.create(Session.prototype) as Session
  function consume(input: SessionMessageInput, target = f.owner) {
    session.redundantTaskNotice = msg => f.tasks.redundantTaskNotice(target, msg)
    return session['prepareQueuedInput'](input)
  }
  const notice = (index: number) => eventToInput(f.events[index]!, { urgency: 'queue' })
  await f.tasks.reportCompletion(f.fact())
  return { ...f, consume, notice }
}

test('parent decides before dequeue: publish both events but start neither turn', async () => {
  const { tasks, owner, id, worker, events, notice, consume } = await fixture()
  const request = notice(0)
  assert.equal(await consume(request), request)
  const decision = { revision: 1, outcome: 'pass' as const, content: '' }
  worker.task!.workflow!.decision = decision
  assert.equal(await consume(request), null)
  delete worker.task!.workflow!.decision
  await tasks.reviewTask(owner, id, 1, 'pass', '')
  assert.equal(events.length, 2)
  const complete = notice(1)
  assert.equal(await consume(request), null)
  assert.equal(await consume(complete), null)
  assert.equal(await consume(complete, 'web:report'), complete)
  assert.ok(await consume({ ...complete, content: 'new evidence' }))
  worker.task!.workflow!.mode = 'agent'
  assert.equal(await consume(complete), complete)
})

test('changes invalidate old request even before resubmission; new request and failure survive', async () => {
  const { tasks, owner, id, worker, fact, notice, consume } = await fixture()
  await tasks.reviewTask(owner, id, 1, 'changes_requested', 'revise')
  assert.equal(await consume(notice(0)), null)
  worker.task = { ...worker.task!, status: 'working', activeRunId: 'second' }
  await tasks.reportCompletion(fact(id, 'second'))
  assert.equal(await consume(notice(0)), null)
  const second = notice(1)
  assert.equal(await consume(second), second)
  await tasks.reviewTask(owner, id, 2, 'blocked', 'blocked')
  assert.equal(await consume(second), null)
  const failed = notice(2)
  assert.equal(await consume(failed), failed)
})
