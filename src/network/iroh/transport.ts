import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import type { BiStream, Connection } from '@number0/iroh'

const KiB = 1024, maxHeader = 128 * KiB
const softQueue = 2 * 1024 * KiB, hardQueue = 3 * 1024 * KiB
const limit = 24, frameSize = 64 * KiB, maxWindow = 512 * KiB, reserve = 8 * KiB
// Dedicated ALPN. Each direction: u16 BE payload length or control word.
// A logical FIN closes TCP output only: ACK and flow control must still pass.
// A 64 KiB socket read has its own word; other sizes stay <= 32 KiB.
const FIN = 0, ACK = 0xffff, PAUSE_ACK = 0xfffe, RESUME = 0xfffd, FULL = 0xfffc, WS = 0x8000

type Ticket = { bytes: number; reserved: number; at: number; urgent: boolean }
type Request = { size: number; urgent: boolean; grant: (ticket: Ticket) => void }

// One outstanding request per producer. FIFO within each class, with bounded
// priority bursts and reserved headroom even if bulk has consumed its window.
/** @internal Exported for deterministic path-transition tests. */
export class Budget {
  constructor(private readonly clock = () => performance.now()) {}
  readonly sockets = new Set<Socket>()

  get queued() {
    // Read live lengths instead of retaining stale write callbacks after reset.
    let bytes = 0
    for (const socket of this.sockets) bytes += socket.writableLength
    return bytes
  }

  private waiting: Request[] = []
  private used = 0
  private control = 0
  private burst = 0
  private window = 32 * KiB
  private epoch = -Infinity
  private currentMin = Infinity
  private previousMin = Infinity

  get windowBytes() { return this.window }
  private cutAt = -Infinity

  async acquire(size: number, urgent: boolean, signal: AbortSignal) {
    signal.throwIfAborted()
    const { promise, resolve, reject } = Promise.withResolvers<Ticket>()
    const request = { size, urgent, grant: resolve }
    const cancel = () => {
      const i = this.waiting.indexOf(request)
      if (i >= 0) this.waiting.splice(i, 1)
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    this.waiting.push(request)
    this.dispatch()
    try { return await promise } finally { signal.removeEventListener('abort', cancel) }
  }

  private dispatch() {
    while (this.waiting.length) {
      const bulk = this.waiting.findIndex(r => !r.urgent)
      const fast = this.waiting.findIndex(r => r.urgent)
      const room = this.window - this.used
      const priority = fast >= 0 && (bulk < 0 || this.burst < 4 || room < KiB)
      // Keep the reserve usable even after a window cut with old bulk in flight.
      const free = priority ? reserve - this.control : 0
      const available = Math.max(0, room) + free
      if (available < KiB) return
      const [next] = this.waiting.splice(priority ? fast : bulk, 1)
      this.burst = priority ? this.burst + 1 : 0
      // Amortize native calls on fast paths. Keep frames small while probing
      // and when an RTT increase signals a slower path or a backed-up peer.
      const fastPath = this.window >= 128 * KiB && this.currentMin < 8
      const chunk = !fastPath ? 16 * KiB : available >= frameSize && next.size >= frameSize ? frameSize : 32 * KiB
      const bytes = Math.min(next.size, chunk, available)
      const reserved = Math.min(bytes, free)
      this.used += bytes - reserved
      this.control += reserved
      next.grant({ bytes, reserved, at: this.clock(), urgent: next.urgent })
    }
  }

  release(ticket: Ticket, acknowledged: boolean) {
    this.control -= ticket.reserved
    this.used -= ticket.bytes - ticket.reserved
    if (acknowledged && !ticket.urgent) {
      // Two 1s buckets: forget LAN minima on relay migration, including after
      // idle gaps. Small priority traffic does not sample the bulk queue.
      const now = this.clock(), elapsed = now - ticket.at
      const epoch = Math.floor(now / 1000)
      if (epoch !== this.epoch) {
        this.previousMin = epoch === this.epoch + 1 ? this.currentMin : Infinity
        this.currentMin = Infinity
        this.epoch = epoch
      }
      this.currentMin = Math.min(this.currentMin, elapsed)
      const extra = elapsed - Math.min(this.currentMin, this.previousMin)
      if (ticket.at > this.cutAt) {
        if (extra > 24) {
          this.window = Math.max(4 * KiB, Math.floor(this.window / 2))
          this.cutAt = now
        } else if (extra < 10 && this.used + ticket.bytes >= this.window / 2) {
          this.window = Math.min(maxWindow, this.window + Math.ceil(ticket.bytes / 2))
        }
      }
    }
    this.dispatch()
  }
}

function reset(stream: BiStream) {
  void stream.send.reset(1n).catch(() => {})
  void stream.recv.stop(1n).catch(() => {})
}

function checkHeader(text: string, port: number) {
  const [line, ...fields] = text.split('\r\n')
  if (!/^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS) \/[!-~]* HTTP\/1\.[01]$/.test(line)) throw Error('Invalid HTTP request')
  const headers = new Map<string, string[]>()
  for (const field of fields) {
    const match = /^([!#$%&'*+.^_`|~\w-]+):([\t\x20-\x7e\x80-\xff]*)$/.exec(field)
    if (!match) throw Error('Invalid HTTP header')
    const key = match[1].toLowerCase()
    const values = headers.get(key) ?? []
    const value = match[2]
    let start = 0, end = value.length
    while (start < end && (value[start] === ' ' || value[start] === '\t')) start++
    while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--
    values.push(value.slice(start, end))
    headers.set(key, values)
  }
  const get = (key: string) => headers.get(key)?.join(',') ?? ''
  if (get('host') !== `127.0.0.1:${port}`) throw Error('Unexpected loopback host')
  const connection = get('connection').toLowerCase().split(',').map(s => s.trim())
  if ((headers.has('content-length') && (!/^\d+$/.test(get('content-length')) || headers.has('transfer-encoding'))) ||
    (headers.has('transfer-encoding') && get('transfer-encoding').toLowerCase() !== 'chunked')) {
    throw Error('Invalid message framing')
  }
  const upgrade = connection.includes('upgrade')
  if (!upgrade && !headers.has('upgrade')) return false
  const key = get('sec-websocket-key')
  if (!upgrade || connection.includes('close') || !line.startsWith('GET ') || !line.endsWith(' HTTP/1.1') ||
    get('upgrade').toLowerCase() !== 'websocket' || get('sec-websocket-version') !== '13' ||
    !/^[a-zA-Z0-9+/]{22}==$/.test(key) || Buffer.from(key, 'base64').toString('base64') !== key ||
    headers.has('transfer-encoding') || (headers.has('content-length') && get('content-length') !== '0')) {
    throw Error('Invalid WebSocket upgrade')
  }
  return true
}

async function firstRequest(socket: Socket, port: number) {
  const header = Buffer.allocUnsafe(maxHeader)
  let length = 0
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    const start = Math.max(0, length - 3)
    const previous = length
    length += chunk.copy(header, length)
    const end = header.subarray(0, length).indexOf('\r\n\r\n', start)
    if (end >= 0) {
      const ws = checkHeader(header.toString('latin1', 0, end), port)
      // Preserve the entire final read, including coalesced body or WS bytes.
      return { head: previous ? Buffer.concat([header.subarray(0, previous), chunk]) : chunk as Buffer, ws }
    }
    if (length >= maxHeader) break
  }
  throw Error('Missing or oversized request')
}

type Stats = { active: number; queuePeak: number; tx: number; rx: number }
type Initial = Awaited<ReturnType<typeof firstRequest>>

async function pipe(socket: Socket, stream: BiStream, budget: Budget, stats: Stats, abort: AbortController, initial?: Initial) {
  const { send, recv } = stream, { signal } = abort
  const pending: Ticket[] = []
  let ws = initial?.ws ?? false, sent = 0, received = 0, priority = -1
  let paused = false, blocked = false, ended = false, sentFin = false
  let wake = Promise.withResolvers<void>()
  let tail = Promise.resolve()
  // N-API writes are async; serialize data and reverse-direction acknowledgements.
  function write(code: number, payload?: Buffer) {
    const packet = Buffer.allocUnsafe(2 + (payload?.length ?? 0))
    packet.writeUInt16BE(code)
    payload?.copy(packet, 2)
    tail = tail.then(() => { signal.throwIfAborted(); return send.writeAll(packet) })
    return tail
  }
  function notify() { wake.resolve(); wake = Promise.withResolvers<void>() }
  signal.addEventListener('abort', notify, { once: true })
  function drained() {
    if (!blocked || socket.writableLength || signal.aborted) return
    blocked = false
    void write(RESUME).catch(() => abort.abort())
  }
  socket.on('drain', drained)
  socket.setNoDelay(true)
  socket.setTimeout(180_000, () => abort.abort())
  budget.sockets.add(socket)
  // Only a successful Upgrade transfers liveness to the WS heartbeat. Check
  // the response prefix in both directions even if split across TCP reads.
  let response = ''
  function observeResponse(bytes: Uint8Array) {
    if (!ws || response.length >= 13) return
    response += Buffer.from(bytes.subarray(0, 13 - response.length)).toString('latin1')
    if (response === 'HTTP/1.1 101 ') socket.setTimeout(0)
  }

  async function push(buffer: Buffer) {
    if (!initial) observeResponse(buffer)
    for (let offset = 0; offset < buffer.length;) {
      while (paused || pending.length >= 64) { signal.throwIfAborted(); await wake.promise }
      const remaining = buffer.length - offset
      const urgent = sent < 4096 || (ws && remaining <= 4096) || remaining <= 1024
      const level = urgent ? 2 : 0
      if (priority !== level) { await send.setPriority(level); priority = level }
      const ticket = await budget.acquire(urgent ? Math.min(4096, remaining) : remaining, urgent, signal)
      if (signal.aborted) { budget.release(ticket, false); signal.throwIfAborted() }
      pending.push(ticket)
      const word = ticket.bytes === frameSize ? FULL : ticket.bytes | (ws && !sent && initial ? WS : 0)
      await write(word, buffer.subarray(offset, offset + ticket.bytes))
      offset += ticket.bytes
      sent += ticket.bytes
      stats.tx += ticket.bytes
    }
  }
  async function upload() {
    if (initial) await push(initial.head)
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) await push(chunk)
    while (paused || pending.length) { signal.throwIfAborted(); await wake.promise }
    sentFin = true
    await write(FIN)
    while (!ended) { signal.throwIfAborted(); await wake.promise }
    await send.finish()
  }
  async function download() {
    while (!signal.aborted) {
      const header = await recv.read(2)
      if (!header.length) {
        if (!ended || !sentFin) throw Error('Premature stream EOF')
        if (!socket.writableFinished) await once(socket, 'finish', { signal })
        return
      }
      const low = header.length === 1 ? (await recv.readExact(1))[0] : header[1]
      const code = header[0] * 256 + low
      signal.throwIfAborted()
      if (code === ACK || code === PAUSE_ACK) {
        const ticket = pending.shift()
        if (!ticket) throw Error('Unexpected ACK')
        paused = code === PAUSE_ACK
        budget.release(ticket, !paused)
        notify()
      } else if (code === RESUME) {
        if (!paused) throw Error('Unexpected RESUME')
        paused = false
        notify()
      } else if (code === FIN) {
        if (ended || blocked) throw Error('Unexpected FIN')
        ended = true
        notify()
        socket.end()
      } else {
        // 0x8000 by itself is 32 KiB. Only the initial (<= 4 KiB)
        // request can set the upgrade flag; a zero-length WS frame is invalid.
        const upgrade = code > WS && code !== FULL
        const size = code === FULL ? frameSize : upgrade ? code & ~WS : code
        if (ended || (upgrade && (received || initial || size > 4096))) throw Error('Invalid frame')
        if (upgrade) ws = true
        const data = await recv.readExact(size)
        signal.throwIfAborted()
        received += size
        stats.rx += size
        if (initial) observeResponse(data)
        // Keep reading reverse ACKs during backpressure. Above the aggregate
        // watermark pause even below the socket HWM, but only if this socket
        // actually queues bytes. Fast control sockets can still make progress.
        const before = budget.queued
        if (before + size > hardQueue || socket.writableLength + size > socket.writableHighWaterMark + maxWindow + reserve + frameSize) {
          throw Error('Queue limit')
        }
        const pressure = before + size >= softQueue
        const previous = socket.writableLength
        const ready = pressure || blocked ? socket.write(data, drained) : socket.write(data)
        if (!ready || (pressure && socket.writableLength)) blocked = true
        stats.queuePeak = Math.max(stats.queuePeak, before - previous + socket.writableLength)
        await write(blocked ? PAUSE_ACK : ACK)
      }
    }
  }
  // A normal TCP close disarms socket.setTimeout, but a peer may still withhold
  // its final ACK or QUIC EOF. Keep that phase bounded too.
  let finalDeadline: NodeJS.Timeout | undefined
  const closing = () => { finalDeadline = setTimeout(() => abort.abort(), 15_000) }
  socket.once('close', closing)
  const cancelled = Promise.withResolvers<never>()
  signal.addEventListener('abort', () => cancelled.reject(signal.reason), { once: true })
  try {
    await Promise.race([Promise.all([upload(), download()]), cancelled.promise])
  } catch (error) {
    abort.abort()
    throw error
  } finally {
    budget.sockets.delete(socket)
    socket.off('close', closing)
    clearTimeout(finalDeadline)
    socket.off('drain', drained)
    for (const ticket of pending.splice(0)) budget.release(ticket, false)
  }
}

class Pool {
  stats: Stats = { active: 0, queuePeak: 0, tx: 0, rx: 0 }
  private sessions = new Set<AbortController>()
  private connections = new Map<Connection, { budget: Budget; users: Set<AbortController> }>()
  private closed = false

  watch(conn: Connection) {
    const existing = this.connections.get(conn)
    if (existing) return existing
    const entry = { budget: new Budget(), users: new Set<AbortController>() }
    this.connections.set(conn, entry)
    const close = () => {
      for (const user of entry.users) user.abort()
      this.connections.delete(conn)
    }
    void conn.closed().then(close, close)
    return entry
  }

  close() {
    this.closed = true
    for (const session of this.sessions) session.abort()
  }

  start(source: { socket: Socket; port: number; connect: () => Promise<Connection> } |
    { stream: BiStream; conn: Connection; connect: () => Promise<Socket> }) {
    if (this.closed || this.sessions.size >= limit) {
      if ('socket' in source) source.socket.destroy()
      else reset(source.stream)
      return
    }
    const abort = new AbortController(), { signal } = abort
    let socket: Socket | undefined, stream: BiStream | undefined
    let group: ReturnType<Pool['watch']> | undefined
    const expire = setTimeout(() => abort.abort(), 15_000)
    const remove = () => {
      clearTimeout(expire)
      group?.users.delete(abort)
      this.sessions.delete(abort)
      this.stats.active = this.sessions.size
    }
    signal.addEventListener('abort', () => {
      socket?.destroy()
      if (stream) reset(stream)
      remove()
    }, { once: true })
    this.sessions.add(abort)
    this.stats.active++
    const attach = (s: Socket) => {
      socket = s
      socket.on('error', () => abort.abort())
      socket.once('close', () => { if (!s.readableEnded || !s.writableFinished) abort.abort() })
      if (signal.aborted || s.destroyed) { s.destroy(); throw Error('Closed socket') }
      s.allowHalfOpen = true
    }
    const run = async () => {
      let initial: Initial | undefined
      if ('socket' in source) {
        attach(source.socket)
        initial = await firstRequest(source.socket, source.port)
        signal.throwIfAborted()
        const conn = await source.connect()
        signal.throwIfAborted()
        group = this.watch(conn)
        group.users.add(abort)
        stream = await conn.openBi()
        if (signal.aborted) reset(stream)
      } else {
        group = this.watch(source.conn)
        group.users.add(abort)
        stream = source.stream
        attach(await source.connect())
      }
      signal.throwIfAborted()
      clearTimeout(expire)
      await pipe(socket!, stream, group.budget, this.stats, abort, initial)
    }
    void run().then(remove, () => abort.abort())
  }
}

export async function listenChild(connect: () => Promise<Connection>) {
  const pool = new Pool()
  const server = createServer({ allowHalfOpen: true, highWaterMark: 64 * KiB }, socket => {
    pool.start({ socket, port, connect })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Missing loopback listener')
  const port = address.port
  let closing: Promise<void> | undefined
  return {
    port, stats: () => ({ ...pool.stats }),
    close() {
      return closing ??= new Promise<void>(resolve => {
        pool.close()
        server.close(() => resolve())
      })
    },
  }
}

export async function serveApproved(conn: Connection, connect: () => Promise<Socket>): Promise<void> {
  const pool = new Pool()
  try {
    while (true) pool.start({ stream: await conn.acceptBi(), conn, connect })
  } catch (error) {
    if (conn.closeReason() === null) throw error
  } finally { pool.close() }
}
