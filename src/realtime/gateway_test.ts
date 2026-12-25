import { once } from 'node:events'
import WebSocket from 'ws'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { serveGateway } from '../gateway/server.ts'
import { RealtimeHub, registerRealtimeRoute } from './hub.ts'
import { REALTIME_MAX_TOPICS, REALTIME_MAX_TOPICS_BYTES } from './protocol.ts'

test('real Node gateway accepts 128 topics at the 32 KiB JSON boundary over a text socket', { timeout: 5000 }, async () => {
  const topics = Array.from({ length: REALTIME_MAX_TOPICS }, (_, index) => ({
    kind: 'chat' as const, projectId: 'fixture', sessionId: `web:${index}`,
  }))
  let padding = REALTIME_MAX_TOPICS_BYTES - Buffer.byteLength(JSON.stringify(topics))
  for (const topic of topics) {
    const count = Math.min(padding, 512 - topic.sessionId.length)
    topic.sessionId += '!'.repeat(count)
    padding -= count
  }
  assert.equal(padding, 0)
  const json = JSON.stringify(topics)
  assert.equal(Buffer.byteLength(json), REALTIME_MAX_TOPICS_BYTES)

  const hub = new RealtimeHub()
  const publisher = hub.registerProject('fixture')
  const app = new Hono()
  registerRealtimeRoute(app, hub, {
    allowDirect: true,
    authorize: request => request.headers.get('authorization') === 'Bearer synthetic-fixture',
    authorizeTopic: () => true,
  })
  const gateway = serveGateway(app, { host: '127.0.0.1', port: 0 })
  const sockets: WebSocket[] = []
  try {
    await gateway.ready
    const open = async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${gateway.addr.port}/api/live/ws`, {
        headers: { authorization: 'Bearer synthetic-fixture' },
      })
      sockets.push(socket)
      await once(socket, 'open')
      return socket
    }
    const subscribe = (socket: WebSocket, selected: typeof topics) => socket.send(JSON.stringify({
      type: 'subscribe', id: 1, subscriptions: selected.map(topic => ({ topic })),
    }))
    const socket = await open()
    subscribe(socket, topics)
    const [ack, binary] = await once(socket, 'message')
    assert.equal(binary, false)
    assert.equal(JSON.parse(ack.toString()).added.length, REALTIME_MAX_TOPICS)
    publisher.chat(topics[0].sessionId, '界\nfixture')
    const [frame, isBinary] = await once(socket, 'message')
    assert.equal(isBinary, false)
    assert.equal(frame.byteLength, hub.stats.journalBytes)
    assert.equal(JSON.parse(frame.toString()).payload, '界\nfixture')
    for (const invalid of [topics.map((topic, i) => i ? topic : { ...topic, projectId: 'fixture!' }),
      [...topics, { ...topics.at(-1)!, sessionId: 'extra' }]]) {
      const rejected = await open()
      subscribe(rejected, invalid)
      assert.equal((await once(rejected, 'close'))[0], 1008)
    }
  } finally {
    for (const socket of sockets) socket.terminate()
    hub.close()
    await gateway.shutdown()
    await gateway.finished
  }
})
