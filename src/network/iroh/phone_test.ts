import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { BiStream } from '@number0/iroh'
import { openLoopbackEndpointForTest, PHONE_ALPN } from './endpoint.ts'
import { installPhoneKeepAlive, PhoneSocket } from './phone.ts'

test('idle phone HTTP closes with FIN even when Android has only consumed the 200 headers', { timeout: 15_000 }, async t => {
  const open = (accept: boolean) => openLoopbackEndpointForTest({ accept, secretKey: randomBytes(32) })
  const server = await open(true)
  t.after(() => server.close())
  const peer = await open(false)
  t.after(() => peer.close())
  const [client, connection] = await Promise.all([
    peer.connect(server.addr(), PHONE_ALPN), server.acceptNext().then(x => x!.accept()).then(x => x.connect()),
  ])
  const json = Buffer.from(JSON.stringify({ sessions: [{ payload: randomBytes(1024 * 1024).toString('base64') }] }))
  const compressed = gzipSync(json)
  const http = createServer((_req, res) => {
    res.setHeader('Content-Encoding', 'gzip')
    res.setHeader('Content-Length', compressed.length)
    res.end(compressed)
  })
  installPhoneKeepAlive(http)
  const stream = await client.openBi()
  await stream.send.writeAll(Buffer.from('GET /api/sessions/summary HTTP/1.1\r\nHost: localhost\r\n\r\n'))
  const socket = new PhoneSocket(await connection.acceptBi())
  const closed = once(socket, 'close')
  const timeout = once(socket, 'timeout')
  http.emit('connection', socket)
  let received = Buffer.alloc(0)
  while (!received.includes('\r\n\r\n')) {
    const data = await stream.recv.read(512)
    assert.ok(data.length)
    received = Buffer.concat([received, data])
  }
  assert.equal(received.subarray(0, 15).toString(), 'HTTP/1.1 200 OK')
  // Let the real HTTP keep-alive timer fire before consuming the rest. With
  // Node's default destroy path the very next read fails with Reset(1).
  await Promise.all([timeout, closed])
  const chunks = [received.subarray(received.indexOf('\r\n\r\n') + 4)]
  while (true) {
    const bytes = await stream.recv.read(65536)
    if (!bytes.length) break
    chunks.push(Buffer.from(bytes))
  }
  const body = Buffer.concat(chunks)
  assert.equal(body.length, compressed.length)
  assert.deepEqual(gunzipSync(body), json)
})

test('a timeout during an unfinished phone response still resets the stream', { timeout: 3000 }, async () => {
  let resets = 0, finishes = 0
  const request = Buffer.from('GET /first HTTP/1.1\r\nHost: localhost\r\n\r\nGET /api/media HTTP/1.1\r\nHost: localhost\r\n\r\n')
  let read = false
  const socket = new PhoneSocket({
    recv: { async read() { if (read) return new Promise(() => {}); read = true; return request }, async stop() {} },
    send: { async writeAll() {}, async reset() { resets++ }, async finish() { finishes++ } },
  } as unknown as BiStream)
  const http = createServer((req, res) => {
    if (req.url === '/first') { res.end('done'); return }
    res.write('partial', () => socket.emit('timeout'))
  })
  installPhoneKeepAlive(http)
  const closed = once(socket, 'close')
  http.emit('connection', socket)
  await closed
  assert.equal(resets, 1)
  assert.equal(finishes, 0)
})
