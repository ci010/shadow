import test from 'node:test'
import assert from 'node:assert/strict'
import { Bus } from '../../bus/bus.ts'
import type { RealtimePublisher } from '../../realtime/hub.ts'
import { observeSessionInvalidations } from './session-realtime.ts'

test('real lifecycle and worker metadata bus facts preserve scoped hints and cleanup', () => {
  const bus = new Bus()
  const calls: Array<Parameters<RealtimePublisher['invalidateSessions']>> = []
  const stop = observeSessionInvalidations(bus, { invalidateSessions: (...args) => { calls.push(args) } })
  bus.emit('session.ended', { sessionId: 'web:worker', agentType: 'general' })
  bus.emit('session.changed', { sessionId: 'web:worker' }) // Task lifecycle/review persistence.
  bus.emit('session.changed', { sessionId: 'web:worker', metadataOnly: true })
  bus.emit('session.follow-up.changed', { sessionId: 'web:worker' })
  bus.emit('background.task.changed', { sessionId: 'web:worker', taskId: 'task-1', status: 'completed' })
  assert.deepEqual(calls, [
    ['web:worker', undefined, undefined],
    ['web:worker', undefined, ['metadata', 'activity', 'work', 'background-tasks', 'scheduled-tasks', 'follow-up']],
    ['web:worker', undefined, ['metadata', 'follow-up']],
    ['web:worker', undefined, ['follow-up']],
    ['web:worker', undefined, ['background-tasks']],
  ])
  stop()
  bus.emit('session.ended', { sessionId: 'web:worker' })
  assert.equal(calls.length, 5)
  bus.stopAll()
})

test('handoff always invalidates full topology even when the source row is unchanged', () => {
  const bus = new Bus()
  const calls: Array<Parameters<RealtimePublisher['invalidateSessions']>> = []
  const stop = observeSessionInvalidations(bus, { invalidateSessions: (...args) => { calls.push(args) } })
  bus.emit('session.handoff', { sessionId: 'web:source', sourceSessionId: 'web:source', targetSessionId: 'web:target' })
  assert.deepEqual(calls, [[undefined, undefined, undefined]], 'neither endpoint may be hidden by a scoped source-only probe')
  stop(); bus.stopAll()
})

test('post-append fallback titles invalidate navigation, tool and runtime messages do not', () => {
  const bus = new Bus()
  const hints: unknown[] = []
  const stop = observeSessionInvalidations(bus, { invalidateSessions: (_id, _turn, changes) => { hints.push(changes) } })
  const location = { sessionId: 'web:one', physicalSessionId: 'web_one-0' }
  bus.emit('session.message.appended', { ...location, message: { role: 'user', content: 'Question' } })
  bus.emit('session.message.appended', { ...location, message: { role: 'user', name: '__compaction_summary__', content: 'Summary' } })
  bus.emit('session.message.appended', { ...location, message: { role: 'user', name: 'runtime-context', content: [
    { type: 'text', text: '<event type="runtime-context-work" source="runtime-context" event-id="12345678-1234-4123-8123-123456789abc" />' },
  ] } })
  bus.emit('session.message.appended', { ...location, message: { role: 'tool', content: 'Result' } })
  assert.deepEqual(hints, [['history', 'metadata'], ['history'], ['history'], ['history']])
  stop(); bus.stopAll()
})
