import type { RealtimeTopic } from '../../src/realtime/protocol.ts'

/** Manual WebSocket peer. No implicit acknowledgement: tests can replay before it. */
export class TestSocket extends EventTarget {
  closed = false
  opened = false
  sent: Array<{ type: string; id: number; subscriptions: Array<{ topic: RealtimeTopic; cursor?: string; snapshot?: boolean; conversation?: boolean }> }> = []
  constructor(readonly url: string) { super() }
  get command() { return this.sent.at(-1)! }
  get topics() { return this.command.subscriptions.map(entry => entry.topic) }
  open() {
    if (this.opened) return
    this.opened = true
    this.dispatchEvent(new Event('open'))
  }
  send(text: string) { this.sent.push(JSON.parse(text)) }
  close() { this.closed = true }
  disconnect() { this.dispatchEvent(new Event('close')) }
  receive(frame: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })) }
  ack(fields: object = {}) {
    this.receive({ type: 'subscribed', id: this.command.id, cursor: 'fixture:0', added: [], removed: [], rejected: [], ...fields })
  }
}

export function socketFixture() {
  const sockets: TestSocket[] = []
  const options = {
    ticket: async () => ['fixture'],
    socket(url: string) { const socket = new TestSocket(url); sockets.push(socket); return socket },
    diagnostic() {},
  }
  async function open() {
    await Promise.resolve()
    const socket = sockets.at(-1)!
    socket.open()
    return socket
  }
  return { sockets, options, open }
}
