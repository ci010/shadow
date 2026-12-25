import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createLiveClient, type LiveEvent, type LiveStatus, type LiveResetReason } from './live-client.ts'
import { socketFixture } from './live-socket-test-helper.ts'
import type { RealtimeTopic } from '../../src/realtime/protocol.ts'

const epoch = '00000000-0000-4000-8000-000000000000'
const cursor = (sequence: number) => `${epoch}:${sequence}`
const topic = (sessionId: string, projectId = 'default'): RealtimeTopic => ({ kind: 'chat', projectId, sessionId })
function harness(t: TestContext, heartbeatTimeoutMs = 1000) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wire = socketFixture()
  const statuses: LiveStatus[] = []
  const client = createLiveClient('http://fixture.invalid/projects/default/', {
    ...wire.options,
    status: status => statuses.push(status), heartbeatTimeoutMs,
  })
  t.after(() => client.dispose())
  const events: LiveEvent[] = []
  const resets: LiveResetReason[] = []
  const subscribe = (value = topic('web:chat-one')) => client.subscribe(value, { event: event => events.push(event), reset: reason => resets.push(reason) })
  const open = async (sequence = 0, fields: object = {}) => {
    t.mock.timers.tick(0)
    const socket = await wire.open()
    socket.ack({ cursor: cursor(sequence), ...fields })
    return socket
  }
  return { client, ...wire, statuses, events, resets, subscribe, open, handshake: wire.open }
}

test('many topics share one physical connection and identical topics share its subscription', async t => {
  const h = harness(t)
  const subscriptions = Array.from({ length: 12 }, (_, index) => h.subscribe(topic(`web:chat-${index}`)))
  assert.equal(h.sockets.length, 0, 'synchronous subscription changes are batched')
  const socket = await h.open()
  await Promise.all(subscriptions.map(subscription => subscription.ready()))
  assert.equal(h.sockets.length, 1)
  const url = new URL(socket.url)
  assert.equal(url.pathname, '/api/live/ws')
  assert.equal(url.search, '')
  assert.equal(socket.topics.length, 12)
  const duplicate = h.subscribe(topic('web:chat-0'))
  await duplicate.ready()
  assert.equal(h.sockets.length, 1, 'another observer does not open another connection')
  duplicate.close()
  for (const subscription of subscriptions) subscription.close()
  t.mock.timers.tick(0)
  assert.deepEqual(socket.topics, [])
  socket.disconnect()
  assert.equal(socket.closed, true)
  assert.equal(h.statuses.at(-1)?.phase, 'idle')
})

test('failed project topics reject readiness without disconnecting healthy projects and can recover', async t => {
  const h = harness(t)
  const healthy = h.subscribe(topic('web:chat', 'one'))
  const failedTopic = topic('web:chat', 'two')
  const failed = h.subscribe(failedTopic)
  const pending = assert.rejects(failed.ready(), /project is unavailable/)
  const socket = await h.open(0, { added: [{ topic: failedTopic, unavailable: true }] })
  await pending
  await healthy.ready()
  await assert.rejects(failed.ready(), /project is unavailable/)
  assert.equal(socket.closed, false)
  assert.equal(h.statuses.at(-1)?.phase, 'live')
  socket.receive({ type: 'event', cursor: cursor(1), topic: topic('web:chat', 'one'), payload: { content: 'healthy' } })
  assert.equal(h.events.length, 1)
  socket.receive({ type: 'topic-reset', reason: 'project-restored', cursor: cursor(1), topics: [failedTopic], unavailable: [] })
  await failed.ready()
  assert.equal(h.sockets.length, 1)
  socket.receive({ type: 'event', cursor: cursor(2), topic: failedTopic, payload: { content: 'recovered' } })
  assert.equal(h.events.length, 2)
  socket.receive({ type: 'topic-reset', reason: 'project-removed', cursor: cursor(2), topics: [failedTopic], unavailable: [failedTopic] })
  await assert.rejects(failed.ready(), /project is unavailable/)
  await healthy.ready()
  assert.equal(socket.closed, false)
})

test('reconnect replays in order, deduplicates cursors and never crosses projects', async t => {
  const h = harness(t)
  const subscription = h.subscribe(topic('web:chat-one', 'one'))
  h.client.subscribe(topic('web:chat-one', 'two'), { event() {}, reset() {} })
  assert.equal(h.client.isLive(), false)
  const socket = await h.open()
  await subscription.ready()
  assert.equal(h.client.isLive(), true)
  const event: LiveEvent = { type: 'event', cursor: cursor(1), topic: topic('web:chat-one', 'one'), payload: { content: 'a' } }
  socket.receive(event)
  socket.disconnect()
  assert.equal(h.client.isLive(), false)
  assert.equal(socket.closed, true)
  t.mock.timers.tick(500)
  const next = await h.handshake()
  assert.deepEqual(next.command.subscriptions.find(s => s.topic.projectId === 'one'), { topic: event.topic, cursor: cursor(1) })
  next.receive(event)
  next.receive({ ...event, cursor: cursor(2), topic: topic('web:chat-one', 'two') })
  next.receive({ ...event, cursor: cursor(3), payload: { content: 'b' } })
  assert.equal(h.client.isLive(), false, 'Replayed events are distinguishable from fresh notifications')
  next.ack({ cursor: cursor(3) })
  assert.equal(h.client.isLive(), true)
  assert.deepEqual(h.events.map(event => event.payload), [{ content: 'a' }, { content: 'b' }])
  socket.receive({ ...event, cursor: cursor(4) })
  assert.equal(h.events.length, 2, 'late callbacks from replaced connections are ignored')
})

test('topic changes reuse the socket and snapshot only new topics on valid replay', async t => {
  const h = harness(t)
  h.subscribe()
  const old = await h.open()
  assert.deepEqual(h.resets, ['subscription'])
  h.subscribe(topic('web:chat-two'))
  assert.equal(old.closed, false, 'keep the stream until the batched topic update')
  assert.equal(h.sockets.filter(socket => !socket.closed).length, 1)
  await h.open()
  assert.equal(old.closed, false)
  assert.equal(old.sent.length, 2)
  assert.equal(h.sockets.filter(socket => !socket.closed).length, 1)
  assert.deepEqual(h.resets, ['subscription', 'subscription'])
})

test('snapshot observers recover after a replayable disconnect but not ordinary topic changes', async t => {
  const h = harness(t)
  let reconnects = 0
  h.client.subscribe({ kind: 'projects' }, { event() {}, reset() {}, reconnected() { reconnects++ } })
  const socket = await h.open()
  assert.equal(reconnects, 0)
  socket.disconnect()
  t.mock.timers.tick(500)
  await h.open()
  assert.equal(reconnects, 1)
  h.subscribe()
  const next = await h.open()
  assert.equal(reconnects, 1)
  next.disconnect()
  t.mock.timers.tick(1000)
  await h.open(10, { added: [{ topic: { kind: 'projects' }, reason: 'expired' }] })
  assert.equal(reconnects, 1, 'an explicit reset already resynchronizes snapshots')
})

test('expired or restarted journals explicitly resynchronize every active observer', async t => {
  const h = harness(t)
  h.subscribe()
  const socket = await h.open(5)
  socket.disconnect()
  t.mock.timers.tick(500)
  const second = await h.open(20, { added: [{ topic: topic('web:chat-one'), reason: 'expired' }] })
  assert.deepEqual(h.resets, ['subscription', 'expired'])
  second.disconnect()
  t.mock.timers.tick(1000)
  await h.open(0, { cursor: '11111111-1111-4111-8111-111111111111:0', added: [{ topic: topic('web:chat-one'), reason: 'epoch' }] })
  assert.deepEqual(h.resets, ['subscription', 'expired', 'epoch'])
})

test('a newly subscribed topic snapshots rather than applying historical replay before readiness', async t => {
  const h = harness(t)
  h.subscribe()
  await h.open(3)
  const newTopic = topic('web:chat-two')
  h.subscribe(newTopic)
  t.mock.timers.tick(0)
  const socket = h.sockets.at(-1)!
  socket.receive({ type: 'event', cursor: cursor(4), topic: newTopic, payload: { content: 'already saved' } })
  assert.equal(h.events.length, 0)
  socket.ack({ cursor: cursor(4) })
  assert.equal(h.resets.at(-1), 'subscription')
  socket.receive({ type: 'event', cursor: cursor(5), topic: newTopic, payload: { content: 'new output' } })
  assert.deepEqual(h.events.map(event => event.payload), [{ content: 'new output' }])
})

test('observable heartbeat prevents false reconnects and silent connections trigger the watchdog', async t => {
  const h = harness(t)
  h.subscribe()
  const socket = await h.open()
  t.mock.timers.tick(900)
  socket.receive({ type: 'heartbeat', cursor: cursor(0) })
  t.mock.timers.tick(900)
  assert.equal(socket.closed, false)
  t.mock.timers.tick(100)
  assert.equal(socket.closed, true)
  assert.equal(h.statuses.at(-1)?.phase, 'reconnecting')
})

test('cancelled readiness and disposal do not submit work or leave reconnect timers', async t => {
  const h = harness(t)
  const subscription = h.subscribe()
  const controller = new AbortController()
  const pending = subscription.ready(controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await h.open()
  h.client.dispose()
  t.mock.timers.tick(100_000)
  assert.equal(h.sockets.length, 1)
  assert.equal(h.sockets[0].closed, true)
})

test('invalid envelopes terminate visibly and manual retry starts from a fresh snapshot', async t => {
  const h = harness(t)
  const subscription = h.subscribe()
  const socket = await h.open()
  socket.dispatchEvent(new MessageEvent('message', { data: '{"type":"event","cursor":"invalid"}' }))
  assert.equal(socket.closed, true)
  assert.equal(h.statuses.at(-1)?.phase, 'error')
  await assert.rejects(subscription.ready(), /Could not validate/)
  h.client.retry()
  const next = await h.open()
  assert.equal(next.command.subscriptions[0].cursor, undefined)
  assert.equal(h.statuses.at(-1)?.phase, 'live')
})


test('transient topic changes keep the live stream when the final topic set is unchanged', async t => {
  const h = harness(t)
  const anchor = h.subscribe(topic('web:anchor'))
  const pane = h.subscribe(topic('web:pane'))
  const socket = await h.open()
  await Promise.all([anchor.ready(), pane.ready()])
  pane.close()
  assert.equal(socket.closed, false, 'topic changes wait for the batched update')
  const replacement = h.subscribe(topic('web:pane'))
  await replacement.ready()
  t.mock.timers.tick(0)
  assert.equal(socket.closed, false)
  assert.equal(h.sockets.length, 1, 'same final topic set does not reconnect')
  replacement.close()
  t.mock.timers.tick(0)
  assert.equal(socket.closed, false)
  assert.deepEqual(socket.topics, [topic('web:anchor')])
  assert.equal(h.sockets.length, 1)
})

test('returning to a closed chat snapshots and isolates observers without reconnecting', async t => {
  const h = harness(t, 100_000)
  h.client.subscribe({ kind: 'sessions', projectId: 'default' }, { event() {}, reset() {} })
  const first = h.subscribe(topic('web:first'))
  const socket = await h.open()
  first.close()
  const second = h.subscribe(topic('web:second'))
  t.mock.timers.tick(0)
  socket.receive({ type: 'event', cursor: cursor(1), topic: topic('web:first'), payload: 'closed' })
  assert.equal(h.events.length, 0)
  socket.ack({ cursor: cursor(1), removed: [topic('web:first')] })
  second.close()
  const returned = h.subscribe(topic('web:first'))
  await h.open(1, { removed: [topic('web:second')] })
  await returned.ready()
  assert.deepEqual(h.resets, ['subscription', 'subscription', 'subscription'])
  socket.receive({ type: 'event', cursor: cursor(2), topic: topic('web:first'), payload: 'visible' })
  assert.deepEqual(h.events.map(event => event.payload), ['visible'])
  t.mock.timers.tick(30_000)
  assert.equal(socket.closed, false)
  assert.equal(h.sockets.length, 1)
  assert.deepEqual(socket.topics.filter(value => value.kind === 'chat'), [topic('web:first')])
})

test('closed chats do not consume the protocol topic budget or follow project switches', async t => {
  const h = harness(t, 100_000)
  const anchor = h.subscribe(topic('web:anchor'))
  const panes = Array.from({ length: 8 }, (_, i) => h.subscribe(topic(`web:pane-${i}`)))
  const socket = await h.open()
  for (const pane of panes) pane.close()
  const active = Array.from({ length: 127 }, (_, i) => h.subscribe(topic(`web:active-${i}`)))
  await h.open()
  assert.equal(socket.sent.length, 2)
  assert.equal(socket.topics.length, 128)
  assert.equal(socket.topics.some(value => value.kind === 'chat' && value.sessionId.startsWith('web:pane')), false)
  anchor.close()
  for (const pane of active) pane.close()
  h.subscribe(topic('web:other', 'other'))
  await h.open()
  assert.deepEqual(socket.topics, [topic('web:other', 'other')])
  assert.equal(h.sockets.length, 1)
  h.client.dispose()
  t.mock.timers.tick(200_000)
  assert.equal(h.sockets.length, 1)
})

for (const mode of ['disconnect', 'retry'] as const) {
  test(`${mode} keeps only active topics without a later cleanup reconnect`, async t => {
    const h = harness(t, 100_000)
    const anchor = h.subscribe(topic('web:anchor'))
    const pane = h.subscribe(topic('web:pane'))
    const socket = await h.open(7)
    pane.close()
    if (mode === 'disconnect') socket.disconnect()
    else h.client.retry()
    t.mock.timers.tick(mode === 'disconnect' ? 500 : 0)
    const next = await h.open(7)
    assert.deepEqual(next.topics, [topic('web:anchor')])
    assert.equal(next.command.subscriptions[0].cursor, mode === 'disconnect' ? cursor(7) : undefined)
    await anchor.ready()
    t.mock.timers.tick(30_000)
    assert.equal(h.sockets.length, 2)
    assert.equal(next.closed, false)
  })
}

test('WS reconnect resends the current topic set once and records bounded failure metadata', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  class FakeSocket extends EventTarget {
    sent: Array<{ id: number; subscriptions: Array<{ topic: RealtimeTopic }> }> = []
    send(text: string) { this.sent.push(JSON.parse(text)) }
    close() {}
    ack(index: number) {
      const command = this.sent[index]
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'subscribed', id: command.id,
        cursor: cursor(1), added: command.subscriptions.map(({ topic }) => ({ topic, reason: 'initial' })), removed: [], rejected: [] }) }))
    }
  }
  const sockets: FakeSocket[] = [], diagnostics: unknown[] = []
  const client = createLiveClient('https://private.test/projects/secret', {
    socket() { const socket = new FakeSocket(); sockets.push(socket); return socket },
    ticket: async () => ['fixture-private-proof'], diagnostic: value => diagnostics.push(value),
  })
  t.after(() => client.dispose())
  const observer = { event() {}, reset() {} }
  const first = client.subscribe(topic('one'), observer)
  const open = async (after: number) => {
    t.mock.timers.tick(after); await Promise.resolve(); await Promise.resolve()
    const socket = sockets.at(-1)!
    socket.dispatchEvent(new Event('open'))
    return socket
  }
  const failed = await open(0)
  assert.deepEqual(failed.sent[0].subscriptions.map(s => s.topic), [topic('one')])
  const second = client.subscribe(topic('two'), observer)
  t.mock.timers.tick(0); assert.equal(failed.sent.length, 1, 'never overlaps subscription commands')
  failed.dispatchEvent(new Event('error'))
  failed.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'private-frame-data' }))
  const recovered = await open(500)
  assert.notEqual(failed, recovered)
  assert.deepEqual(recovered.sent[0].subscriptions.map(s => s.topic), [topic('one'), topic('two')])
  recovered.ack(0); await Promise.all([first.ready(), second.ready()])
  t.mock.timers.tick(100)
  assert.equal(recovered.sent.length, 1)
  assert.deepEqual(diagnostics, [{ transport: 'ws', stage: 'subscribe', code: 'closed', closeCode: 1006, retryAttempt: 1, retryDelayMs: 500 }])
})

test('scoped revocation survives disconnect and a topic change until authorized again', async t => {
  const h = harness(t)
  const removed = topic('one', 'a')
  const one = h.subscribe(removed)
  const socket = await h.open()
  await one.ready()
  const two = h.subscribe(topic('two', 'b'))
  t.mock.timers.tick(0)
  socket.receive({ type: 'topic-reset', reason: 'project-removed', cursor: cursor(1), topics: [removed], unavailable: [removed] })
  socket.ack({ cursor: cursor(1) })
  await two.ready()
  assert.deepEqual(h.resets, ['subscription', 'project-removed', 'subscription'])
  socket.disconnect()
  t.mock.timers.tick(500)
  const next = await h.handshake()
  await assert.rejects(one.ready(), /unavailable/)
  socket.disconnect()
  next.ack({ cursor: cursor(1) })
  await Promise.all([one.ready(), two.ready()])
  assert.equal(h.sockets.length, 2)
  assert.deepEqual(h.resets.filter(reason => reason === 'project-restored'), ['project-restored'])
})

test('late WS subscriptions inherit rejected and unavailable bootstrap topics', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const socket = Object.assign(new EventTarget(), { close() {}, send() {} })
  const client = createLiveClient('https://ws-denial.test', { ticket: async () => ['fixture'], socket: () => socket })
  t.after(() => client.dispose())
  const observer = { event() {}, reset() {} }
  const rejected = { kind: 'resources', projectId: 'a' } as const
  const unavailable = { kind: 'resources', projectId: 'b' } as const
  client.subscribe(rejected, observer); client.subscribe(unavailable, observer)
  t.mock.timers.tick(0); await Promise.resolve(); await Promise.resolve()
  socket.dispatchEvent(new Event('open'))
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'subscribed', id: 1,
    cursor: cursor(1), added: [{ topic: unavailable, unavailable: true }], removed: [], rejected: [rejected] }) }))
  const seen: Array<[string, LiveResetReason]> = []
  const a = client.subscribe(rejected, { event() {}, reset: reason => seen.push(['a', reason]) })
  const b = client.subscribe({ kind: 'folders', projectId: 'b' }, { event() {}, reset: reason => seen.push(['b', reason]),
    projectionUnavailable() { assert.fail('known denial must not fall back to HTTP') },
  })
  await Promise.all([assert.rejects(a.ready(), /not available/), assert.rejects(b.ready(), /unavailable/)])
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'topic-reset', reason: 'project-restored',
    cursor: cursor(2), topics: [unavailable], unavailable: [unavailable] }) }))
  await assert.rejects(b.ready(), /unavailable/, 'a restoration marker alone does not grant access')
  assert.deepEqual(seen, [['a', 'project-removed'], ['b', 'project-removed']])
})
