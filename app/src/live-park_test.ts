import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createLiveClient } from './live-client.ts'
import { socketFixture } from './live-socket-test-helper.ts'

const topic = { kind: 'projects' } as const
const event = (n: number, payload: unknown = n) => ({ type: 'event', cursor: `fixture:${n}`, topic, payload })
const presence = { clientId: 'c41b1bb7-0b27-44e1-ae8a-b2adf85f7ce2', visible: true, focused: true, interactionAgeMs: 0, system: null }
async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const wire = socketFixture()
  let tickets = 0
  const received: unknown[] = []
  const statuses: string[] = []
  const client = createLiveClient('https://fixture.test', {
    ...wire.options, ticket: async () => { tickets++; return ['fixture'] },
    heartbeatTimeoutMs: 5000, status: status => statuses.push(status.phase),
  })
  t.after(() => client.dispose())
  const sub = client.subscribe(topic, { event: data => received.push(data.payload), reset: reason => received.push(reason) })
  t.mock.timers.tick(0)
  const socket = await wire.open()
  socket.ack({ socketPresence: true, conversationOpen: true })
  await sub.ready()
  return { client, socket, sub, received, statuses, wire, tickets: () => tickets }
}

test('park preserves the live stream and ordered cursors without handshakes, UI resets or presence replay', async t => {
  const { client, socket, sub, received, statuses, tickets } = await fixture(t)
  client.suspend(true)
  socket.receive(event(1)); socket.receive({ type: 'heartbeat', cursor: 'fixture:1' })
  socket.receive(event(1)); socket.receive(event(2))
  assert.equal(client.isLive(), false)
  assert.equal(client.canOpenConversation(), false)
  assert.equal(client.reportPresence('p', presence), false)
  await assert.rejects(sub.ready(), { name: 'AbortError' })
  client.retry()
  for (let n = 0; n < 7; n++) {
    t.mock.timers.tick(4000)
    socket.receive({ type: 'heartbeat', cursor: 'fixture:2' })
  }
  t.mock.timers.tick(1999)
  assert.deepEqual(received, ['subscription'])
  assert.equal(socket.closed, false)
  client.resume(); client.resume()
  await sub.ready()
  socket.receive(event(2)); socket.receive(event(3))
  t.mock.timers.tick(0)
  assert.deepEqual(received, ['subscription', 1, 2, 3])
  assert.deepEqual(statuses, ['connecting', 'live'])
  assert.equal(tickets(), 1)
  assert.equal(socket.sent.length, 1)
  assert.equal(client.reportPresence('p', presence), true)
  t.mock.timers.tick(5000)
  assert.equal(socket.closed, true)
})

test('a longer park needs live traffic and repeated suspension cannot move its deadline', async t => {
  const { client, socket, tickets } = await fixture(t)
  client.suspend(true, 300_000)
  for (let i = 0; i < 74; i++) {
    t.mock.timers.tick(4000)
    socket.receive({ type: 'heartbeat', cursor: 'fixture:0' })
  }
  client.suspend(true, 900_000)
  assert.equal(socket.closed, false)
  t.mock.timers.tick(4000)
  assert.equal(socket.closed, true)
  assert.equal(tickets(), 1)
})

test('a queued heartbeat cannot rescue an expired heartbeat budget after a freeze', async t => {
  const { client, socket, tickets } = await fixture(t)
  client.suspend(true, 900_000)
  t.mock.timers.setTime(Date.now() + 6000)
  socket.receive({ type: 'heartbeat', cursor: 'fixture:0' })
  assert.equal(socket.closed, true)
  assert.equal(tickets(), 1)
})

test('repeated warm resumes do not extend the watchdog on a silent socket', async t => {
  const { client, socket, tickets } = await fixture(t)
  for (let i = 0; i < 2; i++) {
    client.suspend(true)
    t.mock.timers.tick(2000)
    client.resume()
  }
  t.mock.timers.tick(999)
  assert.equal(socket.closed, false)
  t.mock.timers.tick(1)
  assert.equal(socket.closed, true)
  assert.equal(tickets(), 1)
})

test('park cancels scheduled subscriptions and readiness, coalesces membership and defers local joins', async t => {
  const { client, socket, received, tickets } = await fixture(t)
  const observer = { event() {}, reset: () => { received.push('join') } }
  client.subscribe(topic, observer)
  const next = client.subscribe({ kind: 'resources', projectId: 'p' }, observer)
  const rejected = assert.rejects(next.ready(), { name: 'AbortError' })
  client.suspend(true)
  await rejected
  socket.receive(event(1))
  client.subscribe(topic, observer)
  t.mock.timers.tick(4999)
  await Promise.resolve()
  assert.deepEqual(received, ['subscription'])
  assert.equal(socket.sent.length, 1)
  client.resume()
  assert.deepEqual(received, ['subscription', 1, 'join', 'join'])
  assert.equal(socket.sent.length, 2)
  assert.equal(socket.command.subscriptions.find(entry => entry.topic.kind === 'projects')?.cursor, 'fixture:1')
  socket.ack({ cursor: 'fixture:1' })
  await next.ready()
  assert.equal(tickets(), 1)
})

for (const reason of ['close', 'error', 'expired', 'frozen', 'count', 'bytes', 'upgrade', 'closing', 'invalid']) {
  test(`park falls back to one fresh foreground recovery on ${reason}`, async t => {
    const { client, socket, received, tickets, wire, sub } = await fixture(t)
    socket.receive(event(1))
    client.suspend(true)
    socket.receive(event(2))
    switch (reason) {
      case 'close': socket.disconnect(); break
      case 'error': socket.dispatchEvent(new Event('error')); break
      case 'expired': t.mock.timers.tick(20_000); client.suspend(true); t.mock.timers.tick(10_000); break
      case 'frozen': t.mock.timers.setTime(Date.now() + 30_001); break
      case 'count': for (let i = 3; i <= 514; i++) socket.receive(event(i)); break
      case 'bytes': for (let i = 3; i <= 5; i++) socket.receive(event(i, '字'.repeat(250_000))); break
      case 'upgrade': client.suspend(); break
      case 'closing': Object.assign(socket, { readyState: 2 }); break
      case 'invalid': socket.receive({ type: 'invalid' }); break
    }
    if (!['frozen', 'closing', 'invalid'].includes(reason)) {
      assert.equal(socket.closed, true)
      t.mock.timers.tick(60_000)
    }
    assert.deepEqual(received, ['subscription', 1])
    assert.equal(tickets(), 1)
    client.resume(); client.resume()
    assert.equal(socket.closed, true)
    socket.receive(event(3)); socket.disconnect()
    t.mock.timers.tick(0)
    const next = await wire.open()
    assert.equal(tickets(), 2)
    assert.equal(next.command.subscriptions[0].cursor, undefined)
    next.ack({ added: [{ topic, reason: 'initial' }], cursor: 'fixture:3' })
    await sub.ready()
    assert.deepEqual(received, reason === 'invalid' ? ['subscription', 1, 2, 'initial'] : ['subscription', 1, 'initial'])
  })
}

for (const reason of ['idle', 'dispose']) {
  test(`park drops buffered frames and cancels timers on ${reason}`, async t => {
    const { client, socket, sub, received, tickets } = await fixture(t)
    client.suspend(true)
    socket.receive(event(1))
    if (reason === 'idle') sub.close()
    else client.dispose()
    assert.equal(socket.closed, true)
    client.resume()
    t.mock.timers.tick(60_000)
    assert.equal(tickets(), 1)
    assert.deepEqual(received, ['subscription'])
  })
}

test('park applies topology resets in wire order and withholds events while access is removed', async t => {
  const { client, socket, received } = await fixture(t)
  client.suspend(true)
  socket.receive(event(1))
  socket.receive({ type: 'topic-reset', reason: 'project-removed', topics: [topic], unavailable: [topic], cursor: 'fixture:2' })
  socket.receive(event(3))
  socket.receive({ type: 'topic-reset', reason: 'project-restored', topics: [topic], unavailable: [], cursor: 'fixture:4' })
  socket.receive(event(5))
  assert.deepEqual(received, ['subscription'])
  client.resume()
  assert.deepEqual(received, ['subscription', 1, 'project-removed', 'project-restored', 5])
  assert.equal(socket.sent.length, 1)
})

test('a subscription change just before background keeps its ack behind foreground verification', async t => {
  const { client, socket, tickets } = await fixture(t)
  const added = { kind: 'resources', projectId: 'p' } as const
  let resets = 0
  const next = client.subscribe(added, { event() {}, reset() { resets++ } })
  t.mock.timers.tick(0)
  assert.equal(socket.sent.length, 2)
  const rejected = assert.rejects(next.ready(), { name: 'AbortError' })
  client.suspend(true)
  await rejected
  socket.ack({ added: [{ topic: added, reason: 'initial' }] })
  // A timely ack must stop its wire timer even while delivery is paused.
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(4000)
    socket.receive({ type: 'heartbeat', cursor: 'fixture:0' })
  }
  assert.equal(socket.sent.length, 2)
  assert.equal(resets, 0)
  assert.equal(socket.closed, false)
  client.resume()
  await next.ready()
  assert.equal(resets, 1)
  assert.equal(tickets(), 1)
})

test('a frozen acknowledgement timer cannot extend the pending subscription deadline', async t => {
  const { client, socket, tickets } = await fixture(t)
  client.subscribe({ kind: 'resources', projectId: 'p' }, { event() {} })
  t.mock.timers.tick(0)
  client.suspend(true, 300_000)
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(4000)
    socket.receive({ type: 'heartbeat', cursor: 'fixture:0' })
  }
  t.mock.timers.setTime(Date.now() + 2001)
  client.resume()
  assert.equal(socket.closed, true)
  assert.equal(tickets(), 1)
})

test('an unrelated ack cannot cancel a parked subscription deadline', async t => {
  const { client, socket, tickets } = await fixture(t)
  client.subscribe({ kind: 'resources', projectId: 'p' }, { event() {} })
  t.mock.timers.tick(0)
  client.suspend(true, 300_000)
  socket.ack({ id: socket.command.id + 1 })
  t.mock.timers.tick(10_000)
  assert.equal(socket.closed, true)
  assert.equal(tickets(), 1)
})

test('missing subscription ack expires the parked socket without retrying in background', async t => {
  const { client, socket, tickets } = await fixture(t)
  client.subscribe({ kind: 'resources', projectId: 'p' }, { event() {}, reset() {} })
  t.mock.timers.tick(0)
  client.suspend(true)
  assert.equal(socket.closed, false)
  t.mock.timers.tick(10_000)
  assert.equal(socket.closed, true)
  t.mock.timers.tick(60_000)
  assert.equal(tickets(), 1)
})

for (const ms of [1_800_000, 3_600_000, 7_200_000, -1, Infinity]) {
  test(`idle heartbeats preserve the parked connection up to the ${ms} limit`, async t => {
    const { client, socket, tickets } = await fixture(t)
    client.suspend(true, ms)
    const finite = ms > 0 && Number.isFinite(ms)
    const duration = finite ? ms : 8_000_000
    for (let elapsed = 4000; elapsed < duration; elapsed += 4000) {
      t.mock.timers.tick(4000)
      socket.receive({ type: 'heartbeat', cursor: 'fixture:0' })
    }
    assert.equal(socket.closed, false)
    t.mock.timers.tick(4000)
    client.resume()
    assert.equal(socket.closed, finite)
    assert.equal(tickets(), 1)
  })
}
