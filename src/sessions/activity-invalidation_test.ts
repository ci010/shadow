import test from 'node:test'
import assert from 'node:assert/strict'
import { createActivityInvalidator, sessionActivityFingerprint } from './activity-invalidation.ts'
import type { RateLimitWait } from '../providers/retry.ts'
import type { SessionActivity } from './ports.ts'
import type { SessionRecovery } from './session-store.ts'

test('activity notifications deduplicate unchanged read-model state but preserve all visible transitions', () => {
  const active: { phase: 'llm' | 'tool'; rateLimitWait?: RateLimitWait; activeRequestId: string } = {
    phase: 'llm', activeRequestId: 'turn-one',
  }
  let waiting = false, recovery: SessionRecovery | undefined
  const source: SessionActivity = { getActiveSession: () => active, isWaitingForCall: () => waiting,
    getSessionRecovery: () => recovery, inputs: { get: () => null } }
  const notifications: string[] = []
  const invalidator = createActivityInvalidator(id => sessionActivityFingerprint(source, id), id => notifications.push(id))
  invalidator.changed('web:one')
  for (let i = 0; i < 100; i++) invalidator.changed('web:one')
  assert.equal(notifications.length, 1)
  for (const change of [
    () => { active.phase = 'tool' },
    () => { active.activeRequestId = 'turn-two' },
    () => { active.rateLimitWait = { status: 429, delayMs: 500, attempt: 1, retryAt: 1000 } },
    () => { waiting = true },
    () => { recovery = { id: 'recovery', reason: 'stopped' } },
  ]) {
    change(); invalidator.changed('web:one')
  }
  assert.equal(notifications.length, 6)
  invalidator.changed('web:two')
  assert.equal(notifications.length, 7, 'session state is isolated')
  invalidator.dispose()
  invalidator.changed('web:one')
  assert.equal(notifications.length, 8)
})

test('bounded eviction and fingerprint failures cause extra notifications, never suppressed updates', () => {
  const notifications: string[] = []
  let fail = false
  const invalidator = createActivityInvalidator(() => { if (fail) throw new Error('unavailable'); return 'same' }, id => notifications.push(id), 1)
  invalidator.changed('one'); invalidator.changed('two'); invalidator.changed('one')
  assert.deepEqual(notifications, ['one', 'two', 'one'])
  fail = true
  invalidator.changed('one')
  fail = false
  invalidator.changed('one')
  assert.equal(notifications.length, 5)
})


test('questions changing within the waiting stage still publish activity for ask subscribers', () => {
  const inputs = new Map<string, unknown>()
  const source = { getActiveSession: () => undefined, isWaitingForCall: () => false,
    getSessionRecovery: () => undefined, inputs } as unknown as Parameters<typeof sessionActivityFingerprint>[0]
  let notifications = 0
  const invalidator = createActivityInvalidator(id => sessionActivityFingerprint(source, id), () => { notifications++ })
  inputs.set('one', { id: 'question-a', question: 'original' })
  invalidator.changed('one')
  invalidator.changed('one')
  inputs.set('one', { id: 'question-a', question: 'updated' })
  invalidator.changed('one')
  inputs.set('one', { id: 'question-b', question: 'updated' })
  invalidator.changed('one')
  assert.equal(notifications, 3)
  inputs.set('one', { id: 'input-a', question: 'first' })
  invalidator.changed('one')
  inputs.set('one', { id: 'input-b', question: 'second' })
  invalidator.changed('one')
  invalidator.changed('one')
  assert.equal(notifications, 5, 'input changes still notify while stage remains waiting')
})

test('read-model wire validation requires complete replacements and validates recovery contents', async () => {
  const { parseSessionActivityReadModel } = await import('./activity-read-model.ts')
  const valid = { stage: 'tool', waitingForCall: false, activeRequestId: 'turn', recovery: null }
  assert.deepEqual(parseSessionActivityReadModel(valid), valid)
  for (const invalid of [null, [], {}, { ...valid, stage: 'unknown' }, { ...valid, waitingForCall: true },
    { ...valid, activeRequestId: '' }, { ...valid, activeRequestId: undefined },
    { ...valid, recovery: undefined }, { ...valid, recovery: { id: 'r', reason: 'failed', pendingToolCalls: -1 } }]) {
    assert.equal(parseSessionActivityReadModel(invalid), undefined)
  }
  const recovery = { id: 'r', reason: 'interrupted', userInvolved: true, pendingToolCalls: 2, providerFailure: 'network' }
  assert.deepEqual(parseSessionActivityReadModel({ ...valid, recovery })?.recovery, recovery)
})
