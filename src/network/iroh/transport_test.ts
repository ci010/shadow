import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createConnection, createServer as tcp, type Server, Socket } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Connection } from '@number0/iroh'
import { WebSocket, WebSocketServer } from 'ws'
import { openLoopbackEndpointForTest, DATA_ALPN } from './endpoint.ts'
import { Budget, listenChild, serveApproved } from './transport.ts'

test('bulk window recovers after a LAN-to-relay RTT step even with frequent fast control ACKs', async () => {
  let now = 0
  const budget = new Budget(() => now)
  const { signal } = new AbortController()
  async function round(rtt: number) {
    const bulk = await budget.acquire(16384, false, signal)
    const control = await budget.acquire(64, true, signal)
    now++
    budget.release(control, true)
    now += rtt - 1
    budget.release(bulk, true)
    now++
  }
  await round(2)
  for (let i = 0; i < 10; i++) await round(90)
  assert.equal(budget.windowBytes, 4096)
  for (let i = 0; i < 24; i++) await round(90)
  assert.ok(budget.windowBytes >= 32768)
  now += 5000
  const previous = budget.windowBytes
  await round(160)
  assert.ok(budget.windowBytes >= previous)
})

async function setup(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const targetPort = addr.port
  const main = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: true })
  const child = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: false })
  const serving: Promise<void>[] = []
  let current: Connection, calls = 0
  async function pair() {
    const [client, host] = await Promise.all([child.connect(main.addr(), DATA_ALPN), (async () => {
      const next = await main.acceptNext()
      assert.ok(next)
      return (await next.accept()).connect()
    })()])
    current = client
    serving.push(serveApproved(host, async () => {
      const socket = dial(targetPort)
      await once(socket, 'connect')
      return socket
    }))
  }
  const listener = await listenChild(async () => { calls++; return current })
  t.after(async () => {
    await listener.close()
    server.close()
    await Promise.all([main.close(), child.close(), ...serving])
  })
  await pair()
  return { ...listener, pair, calls: () => calls, disconnect: () => current.close(0n, new Uint8Array()) }
}

function dial(port: number) {
  const socket = createConnection({ host: '127.0.0.1', port, allowHalfOpen: true })
  socket.on('error', () => socket.destroy())
  return socket
}
const request = (port: number) => `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`
async function collect(socket: Socket) {
  const chunks = []
  for await (const bytes of socket.iterator({ destroyOnReturn: false })) chunks.push(bytes)
  return Buffer.concat(chunks)
}

test('loopback preflight happens before dialing; fragmented request and TCP half-close survive reconnect', { timeout: 10_000 }, async t => {
  const bridge = await setup(t, tcp({ allowHalfOpen: true }, async socket => {
    const bytes = await collect(socket)
    socket.end(bytes)
  }))
  const { port } = bridge
  for (const header of [request(port + 1), request(port).replace('GET', 'CONNECT'),
    request(port).replace('Host:', 'Host: bad\r\nHost:'), request(port).replace('Host:', 'Upgrade: websocket\r\nHost:'),
    request(port).replace('Host:', 'Connection: Upgrade\r\nUpgrade: h2c\r\nHost:'), request(port).replace('Host:', `X: ${'x'.repeat(128 * 1024)}\r\nHost:`)]) {
    const socket = dial(port)
    socket.end(header)
    const result = await collect(socket).catch(error => {
      assert.equal(error.code, 'ECONNRESET') // unread bytes beyond the header cap
      return Buffer.alloc(0)
    })
    assert.equal(result.length, 0)
  }
  assert.equal(bridge.calls(), 0)
  for (let i = 0; i < 2; i++) {
    if (i) { bridge.disconnect(); await bridge.pair() }
    const socket = dial(port)
    const head = i ? request(port) : request(port).replace('Host:', `X: ${'x'.repeat(128 * 1024 - request(port).length - 5)}\r\nHost:`)
    socket.write(head.slice(0, 8))
    await delay(5)
    socket.end(head.slice(8))
    assert.ok((await collect(socket)).equals(Buffer.from(head)))
  }
  assert.equal(bridge.calls(), 2)
})

const MiB = 1024 ** 2
test('simultaneous stalled TCP readers resume in both directions without losing data or blocking a small stream', { timeout: 15_000 }, async t => {
  const target = Promise.withResolvers<Socket>()
  let first = true
  const bridge = await setup(t, tcp({ allowHalfOpen: true }, socket => {
    if (first) { first = false; target.resolve(socket) }
    else { socket.resume(); socket.end('pong') }
  }))
  const { port } = bridge, client = dial(port)
  const upload = Buffer.concat([Buffer.from(request(port)), Buffer.alloc(12 * MiB, 0x31)])
  const download = Buffer.alloc(12 * MiB, 0x53)
  client.end(upload)
  const host = await target.promise
  host.end(download)
  await delay(350)
  const probe = dial(port)
  probe.end(request(port))
  assert.equal((await collect(probe)).toString(), 'pong')
  const start = performance.now()
  const [up, down] = await Promise.all([collect(host), collect(client)])
  assert.ok(up.equals(upload) && down.equals(download))
  t.diagnostic(`duplex resume ${Math.round(performance.now() - start)} ms; queuePeak ${bridge.stats().queuePeak}`)
  assert.ok(bridge.stats().queuePeak <= 608 * 1024)
})

test('HTTP upload/download with WebSocket echo, then disconnect during stalled response', { timeout: 15_000 }, async t => {
  const payload = Buffer.alloc(16 * MiB, 0x39)
  const server = createServer(async (req, res) => {
    if (req.method === 'POST') {
      let size = 0
      for await (const chunk of req) size += chunk.length
      res.end(String(size))
    } else res.end(payload)
  })
  const ws = new WebSocketServer({ server })
  ws.on('connection', client => { client.on('message', data => client.send(data)); client.on('error', () => {}) })
  const bridge = await setup(t, server)
  const url = `127.0.0.1:${bridge.port}`
  const timeouts = t.mock.method(Socket.prototype, 'setTimeout')
  const echo = new WebSocket(`ws://${url}`)
  await once(echo, 'open')
  const legs = timeouts.mock.calls.filter(call => call.arguments[0] === 180_000).map(call => call.this as Socket)
  timeouts.mock.restore()
  assert.equal(legs.length, 2)
  assert.ok(legs.every(socket => socket.timeout === 0))
  let done = false
  const samples: number[] = []
  const ping = async () => {
    while (!done) {
      const at = performance.now()
      echo.send('test')
      const [message] = await once(echo, 'message')
      assert.equal(message.toString(), 'test')
      samples.push(performance.now() - at)
      await delay(10)
    }
  }
  const measuring = ping()
  try {
    for (const method of ['GET', 'POST']) {
      const at = performance.now()
      const response = await fetch(`http://${url}`, { method, body: method === 'GET' ? undefined : payload })
      if (method === 'GET') assert.ok(Buffer.from(await response.arrayBuffer()).equals(payload))
      else assert.equal(await response.text(), String(payload.length))
      t.diagnostic(`${method}: ${Math.round(16_000 / (performance.now() - at))} MiB/s`)
    }
  } finally { done = true; await measuring }
  assert.ok(samples.length > 0)
  t.diagnostic(`echo n=${samples.length} max=${Math.max(...samples).toFixed(2)} ms`)
  const stalled = dial(bridge.port)
  stalled.write(request(bridge.port))
  await delay(200)
  const closed = once(echo, 'close')
  bridge.disconnect()
  await closed
  stalled.destroy()
  assert.equal(bridge.stats().active, 0)
  ws.close()
})

test('24 stalled downloads share one bounded queue; cancellation restores all slots', { timeout: 20_000 }, async t => {
  const payload = Buffer.alloc(8 * MiB, 0x52)
  const targets = new Set<Socket>()
  let slow = true
  const bridge = await setup(t, tcp({ allowHalfOpen: true }, socket => {
    targets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => targets.delete(socket))
    socket.once('data', () => socket.end(slow ? payload : 'ok'))
  }))
  const clients = Array.from({ length: 24 }, () => {
    const socket = dial(bridge.port)
    socket.write(request(bridge.port))
    return socket
  })
  try {
    await Promise.all(clients.map(socket => once(socket, 'readable')))
    await delay(1200)
    const { active, queuePeak } = bridge.stats()
    t.diagnostic(`24 stalled sockets peak ${queuePeak}`)
    assert.equal(active, 24)
    assert.ok(queuePeak > 608 * 1024 && queuePeak <= 3 * MiB)
  } finally { for (const client of clients) client.destroy() }
  await delay(500)
  assert.equal(bridge.stats().active, 0)
  assert.equal(targets.size, 0)
  slow = false
  await Promise.all(clients.map(async () => {
    const socket = dial(bridge.port)
    socket.end(request(bridge.port))
    assert.equal((await collect(socket)).toString(), 'ok')
  }))
})
