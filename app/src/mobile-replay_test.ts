import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveClient } from './live-client.ts'
import { socketFixture } from './live-socket-test-helper.ts'

for (const recovery of ['delta', 'expired', 'denied', 'disposed']) {
  test(`verified mobile recovery from a lost parked socket: ${recovery}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const fixture = socketFixture()
    const client = createLiveClient('https://fixture.test', { ...fixture.options, replayAfterPark: true })
    t.after(() => client.dispose())
    const topic = { kind: 'chat', projectId: 'default', sessionId: 'web:chat-1' } as const
    const received: unknown[] = []
    const sub = client.subscribe(topic, { reset: r => received.push(r), event: e => received.push(e.payload) })
    t.mock.timers.tick(0)
    const first = await fixture.open()
    first.ack()
    await sub.ready()
    const event = (n: number) => ({ type: 'event', topic, cursor: `fixture:${n}`, payload: n })
    first.receive(event(1))
    client.suspend(true, 1_800_000)
    first.receive(event(2))
    first.disconnect()
    t.mock.timers.tick(60_000)
    assert.equal(fixture.sockets.length, 1)
    assert.deepEqual(received, ['subscription', 1])
    if (recovery === 'disposed') {
      client.dispose(); client.resume(); t.mock.timers.tick(0)
      assert.equal(fixture.sockets.length, 1)
      return
    }
    client.resume(); t.mock.timers.tick(0)
    const next = await fixture.open()
    assert.equal(next.command.subscriptions[0]?.cursor, 'fixture:1')
    if (recovery === 'delta') {
      next.receive(event(2)); next.receive(event(2)); next.receive(event(3))
      next.ack({ cursor: 'fixture:3', added: [{ topic }] })
      assert.deepEqual(received, ['subscription', 1, 2, 3])
    } else if (recovery === 'expired') {
      next.ack({ cursor: 'fixture:1024', added: [{ topic, reason: 'expired' }] })
      assert.deepEqual(received, ['subscription', 1, 'expired'])
    } else {
      next.ack({ rejected: [topic] })
      await assert.rejects(sub.ready())
      assert.deepEqual(received, ['subscription', 1, 'project-removed'])
    }
  })
}

test('a silent unlimited park releases its service exactly once and never dials in the background', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const fixture = socketFixture()
  let stopped = 0
  const client = createLiveClient('https://fixture.test', { ...fixture.options, heartbeatTimeoutMs: 5000,
    onParkLost() { stopped++ }, replayAfterPark: true })
  t.after(() => client.dispose())
  const sub = client.subscribe({ kind: 'projects' }, { event() {}, reset() {} })
  t.mock.timers.tick(0)
  const socket = await fixture.open()
  socket.ack(); await sub.ready()
  client.suspend(true, -1)
  t.mock.timers.tick(4000)
  socket.receive({ type: 'heartbeat', cursor: 'fixture:1' })
  t.mock.timers.tick(4999)
  assert.equal(stopped, 0)
  t.mock.timers.tick(1)
  assert.equal(stopped, 1)
  assert.ok(socket.closed)
  t.mock.timers.tick(60_000)
  assert.equal(fixture.sockets.length, 1)
  assert.equal(stopped, 1)
})
