import { Duplex } from 'node:stream'
import type { Server } from 'node:http'
import type { BiStream, Connection } from '@number0/iroh'
import { privateAddress } from './endpoint.ts'

/** In-process loopback socket. One raw HTTP/1.1 or WS byte stream, with
 * backpressure in both directions. No TCP port or client-supplied destination. */
export class PhoneSocket extends Duplex {
  readonly remoteAddress = '127.0.0.1'
  private timer?: NodeJS.Timeout
  private ended = false
  private sent = false
  constructor(private readonly stream: BiStream) {
    super({ allowHalfOpen: true })
    this.on('error', () => { /* Peer reset. */ })
  }
  setNoDelay() { return this }
  setKeepAlive() { return this }
  setTimeout(ms: number, callback?: () => void) {
    clearTimeout(this.timer)
    if (callback) this.once('timeout', callback)
    this.timer = ms && !this.destroyed ? setTimeout(() => this.emit('timeout'), ms).unref() : undefined
    return this
  }
  _read() {
    void this.stream.recv.read(64 * 1024).then(bytes => {
      if (this.destroyed) return
      this.timer?.refresh()
      this.ended = !bytes.length
      this.push(this.ended ? null : Buffer.from(bytes))
    }).catch(() => this.destroy())
  }
  _write(chunk: Buffer, _: BufferEncoding, done: (error?: Error) => void) {
    this.timer?.refresh()
    void this.stream.send.writeAll(chunk).then(() => done(), () => done(new Error('Phone stream closed')))
  }
  _final(done: (error?: Error) => void) {
    void this.stream.send.finish().then(() => { this.sent = true; done() }, () => done(new Error('Phone stream closed')))
  }
  _destroy(error: Error | null, done: (error: Error | null) => void) {
    clearTimeout(this.timer)
    if (!this.sent) void this.stream.send.reset(1n).catch(() => {})
    if (!this.ended) void this.stream.recv.stop(1n).catch(() => {})
    done(error)
  }
}

/** Node normally destroys an idle HTTP socket. On QUIC that sends RESET_STREAM,
 * discarding even bytes already accepted by writeAll but not yet read by Android.
 * Only gracefully end a completed, idle response; errors, shutdown and revocation
 * still go directly through destroy(). No changes to the HTTP timeout policy. */
export function installPhoneKeepAlive(server: Server) {
  const idle = Symbol('idle')
  const latest = new WeakMap<PhoneSocket, symbol>()
  server.prependListener('request', (request, response) => {
    const socket = request.socket
    if (!(socket instanceof PhoneSocket)) return
    // A pipelined request can start before the previous response finishes.
    const current = Symbol()
    latest.set(socket, current)
    response.once('finish', () => {
      if (request.complete && response.shouldKeepAlive && latest.get(socket) === current) latest.set(socket, idle)
    })
  })
  server.on('timeout', socket => {
    if (socket instanceof PhoneSocket && latest.get(socket) === idle && !socket.writableEnded) {
      socket.end(() => socket.destroy())
    } else socket.destroy()
  })
}

// After a quick Android restart the incoming connection can report no selected
// path even while carrying HTTP and WS over its only IP path. Use that evidence
// for display only. Never infer LAN pairing permission or relay forwarding.
export function phonePath(paths: ReturnType<Connection['paths']>) {
  const selected = paths.find(path => path.isSelected)
  if (selected) return selected.isIp ? 'direct' : selected.isRelay ? 'relay' : 'connecting'
  const only = paths.length === 1 ? paths[0] : undefined
  return only?.isIp && !only.isRelay && only.stats.udpTxBytes > 0 && only.stats.udpRxBytes > 0 ? 'direct' : 'connecting'
}

export class PhoneConnections {
  private readonly active = new Map<Connection, string>()
  private readonly sockets = new WeakMap<object, Connection>()
  constructor(private readonly approved: (id: string) => boolean) {}

  peer(socket: object) {
    const conn = this.sockets.get(socket)
    return conn && this.active.get(conn)
  }
  canPair(socket: object) {
    const conn = this.sockets.get(socket)
    if (!conn || !this.active.has(conn)) return false
    const path = conn.paths().find(path => path.isSelected)
    return !!path?.isIp && (privateAddress(path.remoteAddr) || path.remoteAddr.startsWith('[::1]:'))
  }
  path(id: string) {
    for (const [conn, peer] of this.active) if (peer === id) return phonePath(conn.paths())
  }
  close(peer?: string, flush = false) {
    for (const [conn, id] of this.active) if (!peer || peer === id) {
      this.active.delete(conn)
      // Self-signout: deny requests immediately but let the final 204 flush.
      const close = () => conn.close(0n, new Uint8Array())
      if (flush) setTimeout(close, 250).unref()
      else close()
    }
  }
  async serve(conn: Connection, accept: (socket: PhoneSocket) => void) {
    const id = conn.remoteId().toString()
    // Android multiplexes all requests on one connection per Keystore identity.
    // Force-stop can leave the previous QUIC connection half-open until timeout.
    // Replace only this authenticated peer, before counting slots or reporting paths.
    this.close(id)
    const peers = [...this.active.values()]
    if (peers.length >= 16 || (!this.approved(id) && peers.filter(p => !this.approved(p)).length >= 4)) return
    conn.setMaxConcurrentUniStreams(0n)
    conn.setMaxConcurrentBiStreams(24n)
    conn.setReceiveWindow(4n * 1024n * 1024n)
    const sockets = new Set<PhoneSocket>()
    this.active.set(conn, id)
    const expire = setTimeout(() => {
      if (!this.approved(id)) conn.close(0n, new Uint8Array())
    }, 15_000).unref()
    try {
      while (this.active.has(conn)) {
        const stream = await conn.acceptBi()
        if (!this.active.has(conn) || sockets.size >= (this.approved(id) ? 24 : 3)) return
        const socket = new PhoneSocket(stream)
        sockets.add(socket)
        this.sockets.set(socket, conn)
        socket.once('close', () => { sockets.delete(socket); this.sockets.delete(socket) })
        accept(socket)
      }
    } finally {
      this.active.delete(conn)
      clearTimeout(expire)
      for (const socket of sockets) socket.destroy()
    }
  }
}
