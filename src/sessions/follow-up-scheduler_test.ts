import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { FollowUpScheduler, type FollowUpSchedulerHost } from './follow-up-scheduler.ts'
import type { SessionInput, SessionMessageInput } from './input.ts'
import { FOLLOW_UP_MAX_AGE, FOLLOW_UP_MAX_WAKES } from './session-follow-up.ts'
import type { SessionState } from './session-store.ts'

const id = 'example'
const message: SessionMessageInput = {
  id: 'user-message', kind: 'message', policy: 'queue', content: 'new request', timestamp: new Date().toISOString(),
  source: { kind: 'user', sender: { channel: 'web', senderId: 'user', chatId: id, messageId: 'user-message' } },
}

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const now = Date.now()
  const state: SessionState = {
    sessionId: id, segmentIndex: 0, followUp: { next: 'check result', after: 5 },
    sessionFollowUp: { phase: 'follow_up', inputId: 'wake', dueAt: now, startedAt: now, wakes: 0 },
  }
  const deliveries: SessionInput[] = []
  const writes: SessionState[] = []
  const events: string[] = []
  let locked = false
  const host: FollowUpSchedulerHost = {
    stopped: () => false, states: () => ({ [id]: state }), getState: key => host.states()[key], resolveIdentity: key => key,
    canFollowUp: () => true, active: () => false, question: () => false, asyncWork: () => false,
    deleting: () => false, historyConflict: () => undefined, history: async () => [],
    async withStateCreation(key, operation) {
      assert.equal(key, id)
      locked = true
      try { return await operation() } finally { locked = false }
    },
    async saveState(key, snapshot) {
      assert.equal(key, id)
      assert.ok(locked)
      writes.push(snapshot)
    },
    assertFolderAccess: () => events.push('folder'), assertHistoryWritable: () => events.push('history'),
    deliver: async (_, input) => deliveries.push(input),
    changed: () => events.push('changed'), paused: () => events.push('paused'),
  }
  const scheduler = new FollowUpScheduler(host)
  async function tick() {
    t.mock.timers.tick(1)
    await scheduler.settled()
  }
  return { scheduler, state, host, deliveries, writes, events, tick }
}

test('only the scheduler input object can claim; cancellation invalidates even that object', async t => {
  const { scheduler, state, deliveries, writes, tick } = setup(t)
  scheduler.start()
  await tick()
  const [input] = deliveries
  assert.ok(scheduler.hasInput(input))
  assert.equal(await scheduler.claim(id, { ...input }), false)
  assert.equal(writes.length, 0)
  await scheduler.cancel(id)
  assert.equal(writes[0].followUp, null)
  assert.equal(state.sessionFollowUp, undefined)
  assert.equal(await scheduler.claim(id, input), false)
  assert.equal(scheduler.view(id), null)
})

test('real input supersedes a queued wake and preserves the prior plan only as a history notice', async t => {
  const { scheduler, state, deliveries, writes, tick } = setup(t)
  scheduler.start()
  await tick()
  const notice = await scheduler.supersede(id, message)
  assert.equal(notice?.policy, 'silent')
  assert.match(notice!.content, /check result/)
  assert.equal(state.followUp, undefined)
  assert.equal(writes[0].sessionFollowUp, undefined)
  assert.equal(await scheduler.claim(id, deliveries[0]), false)
  assert.equal(writes.length, 1)
})

test('claim checks access and persists before publishing a single wake', async t => {
  const { scheduler, state, host, deliveries, events, tick } = setup(t)
  const saved = Promise.withResolvers<void>()
  host.saveState = async (_, snapshot) => {
    events.push('saving')
    assert.equal(snapshot.sessionFollowUp?.dueAt, 0)
    assert.equal(snapshot.sessionFollowUp?.wakes, 1)
    await saved.promise
  }
  scheduler.start()
  await tick()
  const claim = scheduler.claim(id, deliveries[0])
  assert.deepEqual(events, ['folder', 'history', 'saving'])
  assert.equal(state.sessionFollowUp?.wakes, 0)
  saved.resolve()
  assert.equal(await claim, true)
  assert.equal(events.at(-1), 'changed')
  assert.equal(state.sessionFollowUp?.wakes, 1)
  assert.equal(await scheduler.claim(id, deliveries[0]), false)
})

test('cron and live activity block delivery; release re-arms an unclaimed wake', async t => {
  const { scheduler, host, deliveries, tick } = setup(t)
  let cron = true
  scheduler.start(() => cron)
  await tick()
  cron = false
  host.active = () => true
  scheduler.wake()
  await tick()
  assert.equal(deliveries.length, 0)
  host.active = () => false
  scheduler.wake()
  await tick()
  scheduler.wake()
  await tick()
  assert.equal(deliveries.length, 1)
  scheduler.release(id)
  await tick()
  assert.equal(deliveries.length, 2)
})

for (const limit of ['age', 'wakes']) {
  test(`automatic ${limit} limit pauses durably without completing`, async t => {
    const { scheduler, state, deliveries, writes, events, tick } = setup(t)
    if (limit === 'age') state.sessionFollowUp!.startedAt -= FOLLOW_UP_MAX_AGE
    else state.sessionFollowUp!.wakes = FOLLOW_UP_MAX_WAKES
    scheduler.start()
    await tick()
    assert.equal(deliveries.length, 0)
    assert.equal(writes[0].sessionFollowUp?.dueAt, 0)
    assert.ok(!state.completed)
    assert.deepEqual(events, ['changed', 'paused'])
  })
}

test('shutdown waits for in-flight delivery and rejects a late claim', async t => {
  const { scheduler, host, deliveries, writes } = setup(t)
  const gate = Promise.withResolvers<void>()
  host.deliver = async (_, input) => { deliveries.push(input); await gate.promise }
  scheduler.start()
  t.mock.timers.tick(1)
  assert.equal(deliveries.length, 1)
  host.stopped = () => true
  scheduler.stop()
  let done = false
  const settled = scheduler.settled().then(() => { done = true })
  assert.equal(await scheduler.claim(id, deliveries[0]), false)
  assert.equal(done, false)
  gate.resolve()
  await settled
  assert.equal(done, true)
  assert.equal(writes.length, 0)
})

test('only eligible private user messages reset an explicit opt-out, not a plan', t => {
  const { scheduler, state, host } = setup(t)
  const plan = state.followUp
  scheduler.onUserMessage(state)
  assert.equal(state.followUp, plan)
  state.followUp = null
  scheduler.onUserMessage(state, true)
  assert.equal(state.followUp, null)
  host.canFollowUp = () => false
  scheduler.onUserMessage(state)
  assert.equal(state.followUp, null)
  host.canFollowUp = () => true
  scheduler.onUserMessage(state)
  assert.equal(Object.hasOwn(state, 'followUp'), false)
})

test('metadata cancellation keeps only a matching disarmed receipt; completion always clears both', t => {
  const { scheduler, state, writes } = setup(t)
  const changes = (active: string, completed?: boolean) => {
    const patch = completed === undefined ? {} : { completed }
    scheduler.stageMetadata(state, patch, null, active)
    return patch
  }
  assert.deepEqual(changes('wake'), { followUp: null, sessionFollowUp: undefined })
  state.sessionFollowUp!.dueAt = 0
  assert.deepEqual(changes('other'), { followUp: null, sessionFollowUp: undefined })
  assert.deepEqual(changes('wake'), { followUp: null })
  assert.deepEqual(changes('wake', true), { completed: true, followUp: undefined, sessionFollowUp: undefined })
  assert.ok(state.followUp && state.sessionFollowUp)
  assert.deepEqual(writes, [])
})

test('scheduling requires permission and explicit reopening; omitted plans are untouched', t => {
  const { scheduler, state, host } = setup(t)
  state.completed = true
  const plan = state.followUp
  assert.throws(() => scheduler.stageMetadata(state, {}, plan), /Reopen/)
  const changes = { completed: false }
  scheduler.stageMetadata(state, changes, plan)
  assert.deepEqual(changes, { completed: false, followUp: plan })
  host.canFollowUp = () => false
  assert.throws(() => scheduler.stageMetadata(state, {}, null), /owner Web/)
  const focus = { focus: 'edit' }
  scheduler.stageMetadata(state, focus, undefined)
  assert.deepEqual(focus, { focus: 'edit' })
})
