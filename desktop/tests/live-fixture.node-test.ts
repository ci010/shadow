import assert from 'node:assert/strict'
import { once } from 'node:events'
import { subscribeHub, subscribeLive } from '../../src/testing/live-socket.ts'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createLiveClient } from '../../app/src/live-client.ts'
import { LiveFixture } from './fixtures/live-fixture.ts'

test('fixture output persists paired tools and correlates terminal events with admission', async () => {
  const live = new LiveFixture()
  const sessionId = 'web:fixture-chat'
  const subscription = subscribeHub(live.hub, [
    { kind: 'chat', projectId: 'default', sessionId },
    { kind: 'sessions', projectId: 'default' },
  ], live.hub.cursor)
  const { next } = subscription
  try {
    assert.equal(subscription.ack.cursor, live.hub.cursor)
    const admission = live.admit('fixture-chat')
    assert.deepEqual(Object.keys(admission), ['requestId', 'chatId'])
    assert.equal(next().topic.kind, 'sessions')
    live.chat(sessionId, { event: 'response', content: 'Before tool.' })
    live.chat(sessionId, { event: 'tool_call', toolCall: { name: 'read', arguments: { path: 'fixture.txt' } } })
    live.chat(sessionId, { event: 'tool_result', content: 'Synthetic contents' })
    live.chat(sessionId, { event: 'response', content: 'Partial answer.' })
    live.finish(sessionId, 'failed')
    const events = []
    for (let index = 0; index < 7; index++) events.push(next())
    const terminal = events.find(event => event.payload.event === 'turn_finished')
    assert.equal(terminal.payload.status, 'failed')
    assert.equal(terminal.requestId, admission.requestId)
    assert.ok(events.filter(event => event.topic.kind === 'chat').every(event => event.requestId === admission.requestId))
    assert.equal(events.at(-1).topic.kind, 'sessions')
    assert.equal(live.activeRequests.size, 0)
    const history = live.history(sessionId)
    assert.equal(history[0].content, 'Before tool.')
    const calls = history[1].tool_calls as Array<{ id: string; function: { name: string } }>
    assert.equal(calls[0].id, history[2].tool_call_id)
    assert.equal(calls[0].function.name, 'read')
    assert.equal(history[3].content, 'Partial answer.')
    assert.ok(history.every(message => Number.isFinite(Date.parse(String(message.timestamp)))))
  } finally {
    subscription.close()
    live.close()
  }
  assert.equal(live.hub.stats.clients, 0)
})

test('fixture serves only shared realtime and releases WebSocket subscribers on disconnect and shutdown', async () => {
  const live = new LiveFixture()
  const server = createServer((request, response) => {
    if (!live.handle(request, response)) response.writeHead(404).end()
  })
  live.attach(server)
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    assert.equal(live.allowsRequest(`ws://127.0.0.1:${address.port}/api/live/ws`, base), true)
    assert.equal(live.allowsRequest(`ws://127.0.0.1:${address.port}/other`, base), false)
    assert.equal(live.allowsRequest('ws://other.invalid/api/live/ws', base), false)
    for (const route of ['/api/live', '/api/chat/events', '/v1/stream/spans', '/v1/stream/logs']) {
      assert.equal((await fetch(base + route)).status, 404)
    }
    const open = async (cursor?: string) => subscribeLive(base, await fetch(`${base}/api/live/ws`, { method: 'POST' }),
      [{ kind: 'sessions', projectId: 'default' }], cursor)
    const first = await open()
    assert.equal(live.hub.stats.clients, 1)
    first.socket.terminate()
    for (let attempt = 0; attempt < 100 && live.hub.stats.clients; attempt++) await delay(10)
    assert.equal(live.hub.stats.clients, 0)
    assert.equal(live.sockets.size, 0)
    assert.ok(live.connections.every(connection => connection.closed))
    live.publisher.invalidateSessions('web:missed')
    const resumed = await open(first.ack.cursor)
    assert.equal((await resumed.next()).payload.sessionId, 'web:missed')
    const disconnected = once(resumed.socket, 'close', { signal: AbortSignal.timeout(3000) })
    live.disconnect()
    await disconnected
    for (let i = 0; i < 40; i++) live.publisher.invalidateSessions()
    const second = await open(resumed.ack.cursor)
    assert.ok(live.resets.includes('expired'))
    const restarted = once(second.socket, 'close', { signal: AbortSignal.timeout(3000) })
    live.restart()
    await restarted
    const third = await open(second.ack.cursor)
    assert.ok(live.resets.includes('epoch'))
    const closed = once(third.socket, 'close', { signal: AbortSignal.timeout(3000) })
    live.close()
    await closed
    assert.equal(live.hub.stats.clients, 0)
  } finally {
    live.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('cached chat membership follows ACKs and an empty subscription reuses the same socket', async () => {
  const live = new LiveFixture()
  const server = createServer((request, response) => {
    if (!live.handle(request, response)) response.writeHead(404).end()
  })
  live.attach(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const client = createLiveClient(`http://127.0.0.1:${address.port}/projects/default`)
  const signal = AbortSignal.timeout(5000)
  const open = (sessionId: string) => client.subscribe({ kind: 'chat', projectId: 'default', sessionId }, { event() {}, reset() {} })
  try {
    for (let i = 0; i < 8; i++) {
      const id = `web:chat-${i}`
      const active = open(id)
      await active.ready(signal)
      assert.ok(live.hasChat(id))
      assert.equal(live.activeTopics.length, 1)
      active.close()
    }
    while (live.activeTopics.length) await delay(5, undefined, { signal })
    assert.equal(live.hub.stats.clients, 1, 'empty membership does not imply disconnection')
    const resumed = open('web:chat-0')
    await resumed.ready(signal)
    assert.ok(live.hasChat('web:chat-0'))
    assert.equal(live.connections.length, 1, 'no extra sockets or reconnects')
    resumed.close()
  } finally {
    client.dispose()
    live.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
