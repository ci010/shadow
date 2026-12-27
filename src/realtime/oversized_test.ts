import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RealtimeHub } from './hub.ts'
import { subscribe } from './test-socket.ts'
import { subscriptionFrame } from './ack-frame.ts'
import type { RealtimeSubscriptionAck } from './subscription.ts'

const chat = { kind: 'chat', projectId: 'main', sessionId: 'one' } as const
const other = { ...chat, sessionId: 'two' }
const runs = { kind: 'io-runs', projectId: 'main' } as const
function open(socket: ReturnType<typeof subscribe>, id: number, conversations = [chat, other], projection = false) {
  const topics = projection ? [...conversations, runs] : conversations
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'openConversation', id, conversations,
    subscriptions: topics.map(topic => ({ topic, snapshot: true })) })), false)
}

test('a single snapshot above the default 8 MiB limit falls back without closing the socket', async t => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ diagnostic: reason => diagnostics.push(reason) })
  t.after(() => hub.close())
  let text = 'x'.repeat(8 * 1024 * 1024)
  hub.registerProject('main', undefined, async () => ({ data: { text } }))
  const socket = subscribe(hub, [])
  await socket.ack()
  open(socket, 2, [chat])
  assert.deepEqual((await socket.ack()).conversations, [{ topic: chat, error: 'conversation_too_large' }])
  text = 'small'
  open(socket, 3, [chat])
  assert.deepEqual((await socket.ack()).conversations, [{ topic: chat, data: { text } }])
  assert.deepEqual(diagnostics, ['subscription-conversation-oversized'])
})

test('openConversation errors only the oversized topic on first open and refresh, retaining live membership', async t => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ clientBytes: 1024, diagnostic: reason => diagnostics.push(reason) })
  t.after(() => hub.close())
  const publisher = hub.registerProject('main', undefined, async id => ({ data: { text: id === 'one' ? '界'.repeat(350) : 'ok' } }))
  const socket = subscribe(hub, [])
  await socket.ack()
  for (const id of [2, 3]) {
    open(socket, id)
    const ack = await socket.ack()
    assert.equal(ack.conversationOpen, true)
    assert.equal(ack.cursor, hub.cursor)
    assert.deepEqual(ack.added, id === 2 ? [{ topic: chat }, { topic: other }] : [])
    assert.deepEqual(ack.conversations, [{ topic: chat, error: 'conversation_too_large' }, { topic: other, data: { text: 'ok' } }])
    publisher.chat('one', { event: 'conversation_history_changed' })
    assert.equal((await socket.next()).type, 'event')
  }
  assert.deepEqual(diagnostics, ['subscription-conversation-oversized'])
})

test('ACK uses queue space remaining after replay, but cannot bypass a full queue', async t => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ clientBytes: 1024, diagnostic: reason => diagnostics.push(reason) })
  t.after(() => hub.close())
  const data = { text: 'x'.repeat(500) }
  const publisher = hub.registerProject('main', undefined, async () => ({ data }))
  const socket = subscribe(hub, [])
  const cursor = (await socket.ack()).cursor
  publisher.chat('two', 'x'.repeat(250))
  socket.once('sent', (text: string) => { socket.bufferedAmount = Buffer.byteLength(text) })
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'openConversation', id: 2, conversations: [chat],
    subscriptions: [{ topic: chat }, { topic: other, cursor }] })), false)
  assert.equal((await socket.next()).type, 'event')
  const ack = await socket.ack()
  assert.deepEqual(ack.conversations, [{ topic: chat, error: 'conversation_too_large' }])
  const fullBytes = Buffer.byteLength(JSON.stringify({ ...ack, conversations: [{ topic: chat, data }] }))
  assert.ok(fullBytes <= 1024 && fullBytes + socket.bufferedAmount > 1024)
  assert.ok(Buffer.byteLength(JSON.stringify(ack)) + socket.bufferedAmount <= 1024)
  socket.bufferedAmount = 0
  open(socket, 3, [chat])
  assert.deepEqual((await socket.ack()).conversations, [{ topic: chat, data }])
  socket.bufferedAmount = 1024
  open(socket, 4, [chat])
  await assert.rejects(socket.ack(), /socket closed/)
  assert.equal(socket.closeCode, 1006)
  assert.deepEqual(diagnostics, ['subscription-conversation-oversized', 'slow-client-disconnected'])
})

test('combined ACK sheds only the largest body, including projections, and respects exact UTF-8 boundaries', async t => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ clientBytes: 1200, diagnostic: reason => diagnostics.push(reason) })
  t.after(() => hub.close())
  const data = { text: '界'.repeat(60) }
  hub.registerProject('main', undefined, async () => ({ data }), undefined, () => ({ runs: [{ id: 'x'.repeat(550) }] }))
  const socket = subscribe(hub, [])
  await socket.ack()
  open(socket, 2, [chat, other], true)
  const ack = await socket.ack()
  assert.deepEqual(ack.conversations, [{ topic: chat, data }, { topic: other, data }])
  assert.deepEqual(ack.projections, [{ topic: runs, error: 'projection_unavailable' }])
  assert.deepEqual(diagnostics, ['subscription-projection-oversized'])
  const exact: RealtimeSubscriptionAck = { ...ack, projections: [{ topic: runs, snapshot: { event: 'snapshot', revision: 'test', data: [] } }] }
  const bytes = Buffer.byteLength(JSON.stringify(exact))
  assert.equal(subscriptionFrame(exact, bytes, () => assert.fail()), JSON.stringify(exact))
  const reduced = subscriptionFrame(exact, bytes - 1, kind => assert.equal(kind, 'conversation'))
  assert.ok(Buffer.byteLength(reduced) < bytes)
  assert.equal(JSON.parse(reduced).conversations.filter((entry: { data?: unknown }) => entry.data).length, 1)
})

test('oversized chat has one live and replay representation; only genuinely backlogged clients disconnect', async t => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ clientBytes: 512, diagnostic: reason => diagnostics.push(reason) })
  t.after(() => hub.close())
  const publisher = hub.registerProject('main')
  const fast = subscribe(hub, [chat]), slow = subscribe(hub, [chat]), unrelated = subscribe(hub, [other])
  const cursor = (await fast.ack()).cursor
  await slow.ack(); await unrelated.ack()
  slow.bufferedAmount = 512
  publisher.chat('one', { text: '界'.repeat(200) }, 'request')
  const event = await fast.next()
  assert.deepEqual(event, { type: 'event', cursor: hub.cursor, topic: chat, payload: { event: 'conversation_history_changed' } })
  assert.notEqual(event.cursor, cursor)
  assert.equal(hub.stats.journalBytes, Buffer.byteLength(JSON.stringify(event)))
  assert.equal(slow.closeCode, 1006)
  const resumed = subscribe(hub, [chat], cursor)
  assert.deepEqual(await resumed.next(), event)
  assert.equal((await resumed.ack()).cursor, event.cursor)
  publisher.chat('two', 'ok')
  assert.deepEqual(await unrelated.next(), { type: 'event', cursor: hub.cursor, topic: other, payload: 'ok' })
  assert.deepEqual(diagnostics, ['publication-oversized', 'slow-client-disconnected'])
  assert.equal(hub.stats.clients, 3)
})

test('oversized generation snapshots reset ephemeral state without entering history', async t => {
  const hub = new RealtimeHub({ clientBytes: 512, diagnostic: () => {} })
  t.after(() => hub.close())
  const preview = { responseId: 'r', attemptId: 'a', turnId: 't', sequence: 1, text: 'x'.repeat(600), summary: '', startedAt: 1, tools: [] }
  const publisher = hub.registerProject('main', undefined, undefined, undefined, undefined, () => preview)
  const socket = subscribe(hub, [chat])
  await socket.ack()
  const reset = () => ({ type: 'event', cursor: hub.cursor, topic: chat, payload: { event: 'generation', kind: 'reset' } })
  assert.deepEqual(await socket.next(), reset())
  publisher.generation('one', { event: 'generation', kind: 'snapshot', preview })
  assert.deepEqual(await socket.next(), reset())
  assert.equal(hub.stats.journalCount, 0)
})

test('oversized telemetry resets only its own tail and expires replay across that row', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const hub = new RealtimeHub({ clientBytes: 512, diagnostic: () => {} })
  t.after(() => hub.close())
  const logs = { kind: 'logs', projectId: 'main' } as const
  hub.registerProject('main', { latest: () => 0, query: () => [{ id: 1, text: 'x'.repeat(600) }] })
  const socket = subscribe(hub, [logs, chat])
  const cursor = (await socket.ack()).cursor
  t.mock.timers.tick(1000)
  assert.deepEqual(await socket.next(), { type: 'topic-reset', reason: 'project-restored', cursor: hub.cursor, topics: [logs], unavailable: [] })
  const resumed = subscribe(hub, [logs, chat], cursor)
  assert.deepEqual((await resumed.ack()).added, [{ topic: logs, reason: 'expired' }, { topic: chat }])
})
