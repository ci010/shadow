// Lab only: the target is fixed by the fixture, never supplied by a remote peer.
import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'
import type { BiStream, Connection } from '@number0/iroh'
import { openLoopbackEndpointForTest, DATA_ALPN } from '../../src/network/iroh/endpoint.ts'

import { listenChild as listenOptimized, serveApproved } from '../../src/network/iroh/transport.ts'

export const baseline = process.argv.includes('--baseline')
const chunkSize = 64 * 1024
const streamLimit = 24
export function counters() {
  return { active: 0, peak: 0, queuePeak: 0, drainWaits: 0, inFlight: 0, inFlightPeak: 0, tx: 0, rx: 0, failures: 0, refused: 0 }
}
type Counts = ReturnType<typeof counters>

// Never enqueue promises from 'data' handlers. Advance only after writeAll/drain.
async function pipe(socket: Socket, stream: BiStream, stats: Counts) {
  const send = stream.send, recv = stream.recv
  const controller = new AbortController()
  const signal = controller.signal
  const stop = () => {
    if (signal.aborted) return
    controller.abort()
    socket.destroy()
    void send.reset(1n).catch(() => {})
    void recv.stop(1n).catch(() => {})
  }
  socket.once('error', stop)
  socket.once('close', () => { if (!socket.readableEnded || !socket.writableFinished) stop() })
  socket.setNoDelay(true)
  if (socket.destroyed) { stop(); return }
  async function upload() {
    for await (const bytes of socket.iterator({ destroyOnReturn: false })) {
      const buffer = bytes as Buffer
      for (let offset = 0; offset < buffer.length; offset += chunkSize) {
        signal.throwIfAborted()
        const part = buffer.subarray(offset, offset + chunkSize)
        stats.inFlight += part.length
        stats.inFlightPeak = Math.max(stats.inFlightPeak, stats.inFlight)
        try { await send.writeAll(part) } finally { stats.inFlight -= part.length }
        stats.tx += part.length
      }
    }
    await send.finish()
  }
  async function download() {
    while (!signal.aborted) {
      const chunk = await recv.read(chunkSize)
      if (!chunk.length) { socket.end(); return }
      signal.throwIfAborted()
      stats.rx += chunk.length
      const ready = socket.write(chunk)
      stats.queuePeak = Math.max(stats.queuePeak, socket.writableLength)
      if (!ready) {
        stats.drainWaits++
        await once(socket, 'drain', { signal })
      }
    }
  }
  try { await Promise.all([upload(), download()]) } catch { stats.failures++; stop() }
}

function pool(conn: Connection) {
  const stats = counters()
  const sockets = new Set<Socket>()
  let stopped = false
  function close() {
    stopped = true
    for (const socket of sockets) socket.destroy()
  }
  const closed = conn.closed().then(close, close)
  async function attach(socket: Socket, stream: BiStream | Promise<BiStream>) {
    socket.on('error', () => socket.destroy())
    sockets.add(socket)
    stats.active++
    stats.peak = Math.max(stats.peak, stats.active)
    try {
      const pair = await stream
      if (stopped) socket.destroy()
      await pipe(socket, pair, stats)
    } catch { stats.failures++; socket.destroy() }
    finally { sockets.delete(socket); stats.active-- }
  }
  return { closed, close, attach, stats, available: () => !stopped && stats.active < streamLimit }
}

export async function listenChild(conn: Connection) {
  if (!baseline) return listenOptimized(async () => conn)
  const p = pool(conn)
  const server = createServer({ allowHalfOpen: true, highWaterMark: chunkSize }, socket => {
    if (!p.available()) { p.stats.refused++; socket.destroy(); return }
    void p.attach(socket, conn.openBi())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback listener')
  function close() {
    p.close()
    if (server.listening) server.close()
  }
  void p.closed.then(close)
  return { port: address.port, stats: () => ({ ...p.stats }), close }
}

export function serveFixture(conn: Connection, targetPort: number) {
  if (!baseline) {
    const sockets = new Set<Socket>()
    const close = () => { for (const socket of sockets) socket.destroy() }
    void serveApproved(conn, async () => {
      const socket = createConnection({ host: '127.0.0.1', port: targetPort, allowHalfOpen: true })
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      await once(socket, 'connect')
      return socket
    }).catch(close)
    return { close, stats: () => ({ active: sockets.size }) }
  }
  const p = pool(conn)
  async function accept() {
    while (true) {
      const stream = await conn.acceptBi()
      if (!p.available()) {
        p.stats.refused++
        await Promise.allSettled([stream.recv.stop(1n), stream.send.reset(1n)])
        continue
      }
      const socket = createConnection({ host: '127.0.0.1', port: targetPort, allowHalfOpen: true })
      void p.attach(socket, stream)
    }
  }
  void accept().catch(p.close)
  return { close: p.close, stats: () => ({ ...p.stats }) }
}

export async function createLoopbackBridge(targetPort: number) {
  const main = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: true })
  const child = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: false }).catch(async e => { await main.close(); throw e })
  async function shutdown() { await Promise.all([main.close(), child.close()]) }
  try {
    const [client, server] = await Promise.all([
      child.connect(main.addr(), DATA_ALPN), (async () => {
        const next = await main.acceptNext()
        if (!next) throw new Error('No Iroh peer')
        return (await next.accept()).connect()
      })(),
    ])
    if (!server.remoteId().equals(child.id()) || !client.remoteId().equals(main.id())) throw new Error('Unexpected peer')
    const host = serveFixture(server, targetPort)
    const local = await listenChild(client)
    return { port: local.port, stats: local.stats, hostStats: host.stats, async close() {
      await local.close(); host.close(); client.close(0n, new Uint8Array()); await shutdown()
    } }
  } catch (error) { await shutdown(); throw error }
}
