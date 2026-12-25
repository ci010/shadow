import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import type WebSocket from 'ws'
import type { RealtimeHub } from './hub.ts'
import { isRealtimeEnvelope, type RealtimeEnvelope, type RealtimeTopic } from './protocol.ts'
import type { RealtimeSubscriptionAck, RealtimeTopicReset } from './subscription.ts'

/** Exercise the actual socket callbacks without opening a listener for each hub test. */
class TestSocket extends EventEmitter {
  OPEN = 1
  readyState = this.OPEN
  bufferedAmount = 0
  closeCode?: number
  private readonly messages = on(this, 'sent', { close: ['close'] })
  private id = 0

  send(frame: Buffer | string, options: { binary: boolean }) {
    assert.equal(options.binary, false)
    this.emit('sent', frame.toString())
  }
  close(code = 1000) {
    this.closeCode = code
    this.readyState = 3
    this.emit('close')
  }
  terminate() { this.close(1006) }
  subscribe(topics: RealtimeTopic[], cursor?: string) {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'subscribe', id: ++this.id,
      subscriptions: topics.map(topic => ({ topic, cursor })) })), false)
  }
  async next(): Promise<RealtimeEnvelope | RealtimeSubscriptionAck | RealtimeTopicReset> {
    const result = await this.messages.next()
    assert(!result.done, 'socket closed')
    const frame = JSON.parse(result.value[0])
    if (frame.type !== 'subscribed' && frame.type !== 'topic-reset') assert(isRealtimeEnvelope(frame))
    return frame
  }
  async ack() {
    const frame = await this.next()
    assert.equal(frame.type, 'subscribed')
    return frame
  }
}

export function subscribe(hub: RealtimeHub, topics: RealtimeTopic[], cursor?: string, authorize = (_topic: RealtimeTopic) => true) {
  const socket = new TestSocket()
  hub.connectSocket(socket as unknown as WebSocket, authorize)
  socket.subscribe(topics, cursor)
  return socket
}
