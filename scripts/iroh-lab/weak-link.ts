// From repo root: node --import tsx scripts/iroh-lab/weak-link.ts [--baseline]
// Real Iroh, one QUIC connection per trial. No renderer, public relay or system shaping.
import assert from 'node:assert/strict'
import type { BiStream, SendStream } from '@number0/iroh'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { Endpoint, EndpointAddr, RelayMode, type Connection } from '@number0/iroh'
import { WebSocket, WebSocketServer } from 'ws'
import { baseline, listenChild, serveFixture } from './bridge.ts'

const ip = '127.0.0.1', MiB = 1024 ** 2
const alpn = Buffer.from(`shadow/iroh-lab/weak/${baseline ? 1 : 2}`)
const bytesPerMs = 1000, propagationMs = 12, queueBytes = 256 * 1024
const size = 6 * MiB, intervalMs = 50
const now = () => performance.now()
const round = (n: number) => +n.toFixed(2)

async function endpoint() {
  const builder = Endpoint.builder()
  builder.applyMinimal()
  builder.relayMode(RelayMode.disabled())
  builder.bindAddr(`${ip}:0`)
  builder.bindAddr('[::1]:0')
  builder.alpns([alpn])
  const ep = await builder.bind()
  const bound = ep.boundSockets()
  assert.ok(bound.every(a => a.startsWith(`${ip}:`) || a.startsWith('[::1]:')))
  const port = Number(bound.find(a => a.startsWith(`${ip}:`))?.split(':')[1])
  assert.ok(port > 0)
  return { ep, port }
}

// Model a bounded transport write buffer *before* native QUIC. A UDP proxy
// cannot pin Iroh's selected route (the peers discover a faster direct path).
// All streams share a FIFO per direction. This models neither QUIC packet
// scheduling nor loss: priority in the native stack cannot reorder this FIFO.
function lane(conn: Connection) {
  const stats = { bytes: 0, peak: 0, waits: 0, streams: 0 }
  let finish = 0, queued = 0
  let space = Promise.withResolvers<void>()
  const wrap = (pair: BiStream): BiStream => {
    stats.streams++
    const native = pair.send
    let tail = Promise.resolve(), failure: unknown
    const send: SendStream = {
      async writeAll(data) {
        assert.ok(data.length <= queueBytes)
        while (queued + data.length > queueBytes) {
          stats.waits++
          await space.promise
        }
        if (failure) throw failure
        const payload = Buffer.from(data)
        queued += payload.length
        stats.peak = Math.max(stats.peak, queued)
        finish = Math.max(now(), finish) + payload.length / bytesPerMs
        const due = finish + propagationMs
        // Resolve on admission; serialize actual native writes per stream.
        const ready = delay(Math.ceil(due - now()))
        tail = tail.then(async () => {
          try {
            await ready
            if (!failure) {
              await native.writeAll(payload)
              stats.bytes += payload.length
            }
          } catch (error) { failure = error }
          finally {
            queued -= payload.length
            space.resolve(); space = Promise.withResolvers<void>()
          }
        })
      },
      async finish() { await tail; if (failure) throw failure; await native.finish() },
      reset(code) { failure = Error('Stream reset'); return native.reset(code) },
      setPriority: p => native.setPriority(p), priority: () => native.priority(),
      stopped: () => native.stopped(), id: () => native.id(),
      write: async () => { throw Error('Unshaped partial write') },
    }
    return { send, recv: pair.recv }
  }
  // Only the bridge API subset is exposed. No fallback to unshaped streams.
  const shaped = {
    openBi: async () => wrap(await conn.openBi()), acceptBi: async () => wrap(await conn.acceptBi()),
    closed: () => conn.closed(), closeReason: () => conn.closeReason(),
  } as Connection
  return { shaped, stats }
}

async function connect(main: Endpoint, child: Endpoint, addr: string) {
  const [client, server] = await Promise.all([
    child.connect(new EndpointAddr(main.id(), undefined, [addr]), alpn),
    (async () => {
      const next = await main.acceptNext()
      assert.ok(next)
      return (await next.accept()).connect()
    })(),
  ])
  assert.ok(server.remoteId().equals(child.id()) && client.remoteId().equals(main.id()))
  for (const conn of [server, client]) conn.setReceiveWindow(BigInt(4 * MiB))
  return { client, server }
}

function verify(conn: Connection) {
  const paths = conn.paths()
  assert.ok(paths.some(p => p.isSelected && p.isIp && /^(127\.0\.0\.1:|\[::1\]:)/.test(p.remoteAddr)), JSON.stringify(paths))
}

async function fixture() {
  let produced = 0
  const block = Buffer.alloc(64 * 1024, 0x53)
  const http = createServer(async (req, res) => {
    const total = req.url === '/bulk' ? size : 256 * MiB
    res.setHeader('Content-Length', total)
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    try {
      for (let offset = 0; offset < total; offset += block.length) {
        produced += block.length
        if (!res.write(block)) await once(res, 'drain', { signal: abort.signal })
      }
      res.end()
    } catch { res.destroy() }
  })
  const ws = new WebSocketServer({ server: http, path: '/echo', maxPayload: 256, perMessageDeflate: false })
  ws.on('connection', socket => {
    socket.on('error', () => socket.terminate())
    socket.on('message', data => socket.send(data))
  })
  http.listen(0, ip)
  await once(http, 'listening')
  const address = http.address()
  assert.ok(address && typeof address === 'object')
  return { port: address.port, produced: () => produced, close() {
    for (const socket of ws.clients) socket.terminate()
    ws.close(); http.closeAllConnections(); http.close()
  } }
}

async function download(port: number) {
  const req = get({ host: ip, port, path: '/bulk', agent: false })
  const [res] = await once(req, 'response')
  assert.equal(res.statusCode, 200)
  let received = 0
  for await (const chunk of res) {
    assert.ok(chunk[0] === 0x53 && chunk.at(-1) === 0x53)
    received += chunk.length
  }
  assert.equal(received, size)
}

async function measure(port: number, wire: Record<'down' | 'up', ReturnType<typeof lane>['stats']>, client: Connection, server: Connection) {
  const ws = new WebSocket(`ws://${ip}:${port}/echo`, { perMessageDeflate: false })
  const samples: number[] = [], pending = new Map<string, number>()
  let timer: NodeJS.Timeout | undefined
  try {
    await once(ws, 'open')
    ws.send('warmup')
    await once(ws, 'message')
    verify(client); verify(server)
    ws.on('message', data => {
      const key = data.toString(), at = pending.get(key)
      assert.ok(at !== undefined)
      samples.push(now() - at)
      pending.delete(key)
    })
    const cpu = process.cpuUsage(), before = wire.down.bytes, start = now()
    let id = 0
    timer = setInterval(() => {
      const key = String(++id)
      pending.set(key, now())
      ws.send(key)
    }, intervalMs)
    await download(port)
    const elapsed = now() - start, usage = process.cpuUsage(cpu)
    clearInterval(timer)
    const forwarded = wire.down.bytes - before
    assert.ok(forwarded >= size && elapsed >= size / bytesPerMs)
    // Include even the last probes sent during the transfer, not just fast replies.
    while (pending.size) await delay(10)
    assert.ok(samples.length >= 100)
    samples.sort((a, b) => a - b)
    verify(client); verify(server)
    assert.ok(wire.down.streams === 2 && wire.up.streams === 2 && wire.up.bytes > samples.length)
    return { durationMs: round(elapsed), goodputMbps: round(size * 8 / elapsed / 1000), forwarded,
      probes: samples.length, p50ms: round(samples[Math.ceil(samples.length / 2) - 1]),
      p95ms: round(samples[Math.ceil(samples.length * .95) - 1]), maxMs: round(samples.at(-1)!),
      cpuPct: round((usage.user + usage.system) / elapsed / 10),
      wire: { down: { ...wire.down }, up: { ...wire.up } }, selected: client.paths()[0].remoteAddr }
  } finally { clearInterval(timer); ws.terminate() }
}

async function stalled(local: Awaited<ReturnType<typeof listenChild>>, host: ReturnType<typeof serveFixture>, produced: () => number) {
  const before = produced(), samples = []
  const socket = createConnection({ host: ip, port: local.port })
  socket.on('error', () => socket.destroy())
  socket.write(`GET /stall HTTP/1.1\r\nHost: ${ip}:${local.port}\r\nConnection: close\r\n\r\n`)
  try {
    // TCP may advertise more receive space once after the initial pause.
    // Require 6 s without any production, not just two equal fixed samples.
    for (let i = 0; i < 26; i++) {
      await delay(750)
      samples.push((produced() - before) / MiB)
      if (i >= 13 && samples[i] === samples[i - 8]) break
    }
    assert.ok(samples[0] > 0 && samples.at(-1)! < 256 && samples.at(-1) === samples.at(-9), JSON.stringify(samples))
  } finally { socket.destroy() }
  for (let i = 0; i < 60 && (local.stats().active || host.stats().active); i++) await delay(50)
  const cleanup = { child: local.stats().active, host: host.stats().active }
  assert.deepEqual(cleanup, { child: 0, host: 0 })
  return { producedMiB: samples, cleanup, queuePeak: local.stats().queuePeak }
}

async function run(trial: number) {
  const target = await fixture(), main = await endpoint(), child = await endpoint()
  try {
    const { client, server } = await connect(main.ep, child.ep, `${ip}:${main.port}`)
    const down = lane(server), up = lane(client)
    const wire = { down: down.stats, up: up.stats }
    const host = serveFixture(down.shaped, target.port), local = await listenChild(up.shaped)
    try {
      const result = await measure(local.port, wire, client, server)
      console.log(JSON.stringify({ trial, baseline, ...result }))
      if (trial === 3) console.log(JSON.stringify({ baseline, stall: await stalled(local, host, target.produced) }))
    } finally { await local.close(); host.close(); client.close(0n, new Uint8Array()) }
  } finally {
    target.close()
    await Promise.all([main.ep.close(), child.ep.close()])
  }
}

console.log(JSON.stringify({ bytesPerMs, propagationMs, queueBytes, size, intervalMs, baseline }))
for (let trial = 1; trial <= 3; trial++) {
  const timeout = setTimeout(() => { throw Error(`Timeout: trial ${trial}`) }, 45_000)
  try { await run(trial) } finally { clearTimeout(timeout) }
}
