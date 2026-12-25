import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isRealtimeEnvelope } from './protocol.ts'
import { parseRealtimeSocketCommand } from './subscription.ts'

const chat = { kind: 'chat', projectId: 'owner', sessionId: 'web:chat' }
test('subscriptions require unique, bounded topics with valid Project ownership and no unknown fields', () => {
  const subscribe = (...topics: unknown[]) => parseRealtimeSocketCommand(JSON.stringify({
    type: 'subscribe', id: 1, subscriptions: topics.map(topic => ({ topic })),
  }))
  const sessions = { kind: 'sessions', projectId: 'owner' }
  const command = subscribe(sessions, chat)
  assert('subscriptions' in command)
  assert.deepEqual(command.subscriptions.map(entry => entry.topic), [sessions, chat])
  assert.throws(() => subscribe(chat, chat), /Duplicate/)
  for (const topic of [
    null, { kind: 'sessions' }, { ...sessions, projectId: '' }, { ...sessions, unknown: 'value' },
    { ...chat, sessionId: '' }, { ...chat, sessionId: 'a'.repeat(513) }, { ...chat, projectId: 'bad\nid' },
    { kind: 'nodes', projectId: 'one', forged: true },
  ]) assert.throws(() => subscribe(topic))
  for (const text of ['{}', 'null', 'bad']) assert.throws(() => parseRealtimeSocketCommand(text))
})

test('event and heartbeat envelopes validate cursors and request IDs; membership uses separate socket messages', () => {
  const cursor = 'epoch:1'
  assert(isRealtimeEnvelope({ type: 'heartbeat', cursor }))
  assert(!isRealtimeEnvelope({ type: 'heartbeat', cursor: 'bad' }))
  assert(!isRealtimeEnvelope({ type: 'event', cursor, topic: chat, payload: {}, requestId: 5 }))
  for (const type of ['ready', 'reset', 'unavailable']) {
    assert(!isRealtimeEnvelope({ type, cursor, topics: [chat], reason: 'initial' }))
  }
})
