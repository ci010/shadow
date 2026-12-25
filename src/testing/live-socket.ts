import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import WebSocket from 'ws'
import type { RealtimeHub } from '../realtime/hub.ts'
import type { RealtimeTopic } from '../realtime/protocol.ts'
import { REALTIME_SOCKET_PATH, REALTIME_SOCKET_PROTOCOL } from '../realtime/socket-ticket.ts'
import type { RealtimeSubscriptionAck } from '../realtime/subscription.ts'

function subscribe(topics: RealtimeTopic[], cursor?: string) {
  return JSON.stringify({ type: 'subscribe', id: 1, subscriptions: topics.map(topic => ({ topic, cursor })) })
}

function checkAck(ack: RealtimeSubscriptionAck, topics: RealtimeTopic[]) {
  assert.equal(ack.type, 'subscribed')
  assert.equal(ack.id, 1)
  assert.deepEqual(ack.rejected, [])
  assert.deepEqual(ack.added.map(entry => entry.topic), topics)
  return ack
}

/** Publisher tests: exercise the real socket parser and capture synchronous replay before the ACK. */
export function subscribeHub(hub: RealtimeHub, topics: RealtimeTopic[], cursor?: string) {
  const frames: ReturnType<typeof JSON.parse>[] = []
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, bufferedAmount: 0,
    send(frame: string | Buffer) { frames.push(JSON.parse(String(frame))) },
    close() { socket.emit('close') },
    terminate() { socket.close() },
  })
  hub.connectSocket(socket as unknown as WebSocket, () => true)
  socket.emit('message', Buffer.from(subscribe(topics, cursor)), false)
  const index = frames.findIndex(frame => frame.type === 'subscribed')
  assert.notEqual(index, -1, 'expected synchronous subscription ACK')
  const ack = checkAck(frames.splice(index, 1)[0], topics)
  return {
    ack, frames, close: socket.close,
    next() {
      const frame = frames.shift()
      assert.equal(frame?.type, 'event')
      return frame
    },
  }
}

/** Gateway tests: redeem an authenticated POST ticket and wait for membership before publishing. */
export async function subscribeLive(base: string, ticket: Response, topics: RealtimeTopic[], cursor?: string) {
  assert.equal(ticket.status, 200)
  const { protocol, proof } = await ticket.json()
  assert.equal(protocol, REALTIME_SOCKET_PROTOCOL)
  const socket = new WebSocket(base.replace(/^http/, 'ws') + REALTIME_SOCKET_PATH, [protocol, proof], { handshakeTimeout: 5000 })
  try {
    await once(socket, 'open')
    assert.equal(socket.protocol, protocol)
    const messages = on(socket, 'message', { close: ['close'], signal: AbortSignal.timeout(10000) })
    const receive = async () => {
      const frame = await messages.next()
      assert(!frame.done, 'live socket closed before expected message')
      return JSON.parse(String(frame.value[0]))
    }
    socket.send(subscribe(topics, cursor))
    const replay: ReturnType<typeof JSON.parse>[] = []
    let frame = await receive()
    while (frame.type === 'event') {
      replay.push(frame)
      frame = await receive()
    }
    const ack = checkAck(frame, topics)
    return { socket, ack, next: async () => replay.shift() ?? receive() }
  } catch (error) {
    socket.terminate()
    throw error
  }
}
