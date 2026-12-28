import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { EndpointBuilder, RelayMode, SecretKey } from '@number0/iroh'
import type { ProtectedDeviceKeyStore } from '../../cluster/device-credentials.ts'
import { loadEndpointKey, openLoopbackEndpointForTest, openPrivateEndpoint, SHADOW_ALPN } from './endpoint.ts'

test('endpoint keys are independent, persistent, and never repaired silently', async () => {
  const device = Buffer.from('device record')
  const records = new Map<string, Uint8Array>([['device', device]])
  const signal = new AbortController().signal
  const store: ProtectedDeviceKeyStore = {
    providerId: 'test',
    async load(id) { return records.get(id) ?? null },
    async save(id, value) { records.set(id, value) },
  }
  await assert.rejects(loadEndpointKey(store, 'device', false, signal), /Missing paired/)
  assert.equal(records.size, 1)
  const [first, simultaneous] = await Promise.all([
    loadEndpointKey(store, 'device', true, signal),
    loadEndpointKey(store, 'device', true, signal),
  ])
  assert.deepEqual(simultaneous, first)
  assert.equal(first.length, 32)
  assert.deepEqual(await loadEndpointKey(store, 'device', false, signal), first)
  assert.deepEqual(await loadEndpointKey(store, 'device', true, signal), first)
  assert.equal(records.get('device'), device)
  const slot = [...records.keys()].find(id => id !== 'device')!
  records.set(slot, device)
  await assert.rejects(loadEndpointKey(store, 'device', true, signal), /Invalid protected/)
  assert.equal(records.get(slot), device)
  const controller = new AbortController()
  await assert.rejects(loadEndpointKey({ ...store, async load() {
    controller.abort()
    return null
  } }, 'other', true, controller.signal), { name: 'AbortError' })
  assert.equal(records.size, 2)
})

test('production endpoint rejects absent or invalid relay rather than falling back', async () => {
  const options = { secretKey: randomBytes(32), accept: false }
  for (const relayUrl of ['', 'http://127.0.0.1', 'https://user@127.0.0.1', 'https://127.0.0.1/path',
    'https://127.0.0.1:8443', 'https://127.0.0.1:9444', 'https://127.0.0.1:9443/?x']) {
    await assert.rejects(openPrivateEndpoint({ ...options, relayUrl }), /HTTPS relay origin/)
  }
  await assert.rejects(openPrivateEndpoint({ ...options, relayUrl: 'https://127.0.0.1', signal: AbortSignal.abort() }),
    { name: 'AbortError' })
})

test('cold relay binding keeps the selected HTTPS port and QAD on UDP 7842', async t => {
  const mode = t.mock.method(EndpointBuilder.prototype, 'relayMode')
  const stop = new Error('skip external bind')
  t.mock.method(EndpointBuilder.prototype, 'bind', async () => { throw stop })
  for (const relayUrl of ['https://relay.test', 'https://relay.test:9443']) {
    await assert.rejects(openPrivateEndpoint({ secretKey: randomBytes(32), accept: false, relayUrl }), stop)
    const map = mode.mock.calls.at(-1)!.arguments[0].relayMap()
    assert.deepEqual(map.get(relayUrl), { url: relayUrl + '/', quicPort: 7842 })
  }
})

test('LAN listeners and dialers start with an empty, hot-addable relay map', async t => {
  // Both disabled and custom([]) initially report zero home relays. Only the
  // latter can later establish a home relay without replacing the endpoint.
  const mode = t.mock.method(EndpointBuilder.prototype, 'relayMode')
  for (const accept of [true, false]) {
    const ep = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept })
    t.after(() => ep.close())
    const selected = mode.mock.calls.at(-1)!.arguments[0]
    assert.equal(selected.toString(), RelayMode.customFromUrls([]).toString())
    assert.deepEqual(selected.relayMap().urls(), [])
    assert.deepEqual(ep.homeRelayStatus(), [])
  }
  assert.equal(mode.mock.callCount(), 2)
})

test('native QUIC exchanges both halves of a loopback-only stream without relays', { timeout: 15000 }, async t => {
  const secretKey = randomBytes(32)
  const server = await openLoopbackEndpointForTest({ secretKey, accept: true })
  t.after(() => server.close())
  const client = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: false })
  t.after(() => client.close())
  assert.ok(server.id().equals(SecretKey.fromBytes(secretKey).public()))
  for (const endpoint of [server, client]) {
    assert.equal(endpoint.addr().relayUrl(), null)
    assert.deepEqual(endpoint.homeRelayStatus(), [])
    const addresses = endpoint.addr().directAddresses()
    assert.ok(addresses.length)
    for (const addr of addresses) assert.match(addr, /^(127\.0\.0\.1|\[::1\]):\d+$/)
  }
  const [outgoing, incoming] = await Promise.all([
    client.connect(server.addr(), SHADOW_ALPN),
    (async () => {
      const next = await server.acceptNext()
      assert.ok(next)
      return (await next.accept()).connect()
    })(),
  ])
  assert.ok(outgoing.remoteId().equals(server.id()))
  assert.ok(incoming.remoteId().equals(client.id()))
  assert.equal(Buffer.from(incoming.alpn()).toString(), 'shadow/device/1')
  const a = await outgoing.openBi()
  const send = a.send
  await send.writeAll(Buffer.from('hello'))
  await send.finish()
  const b = await incoming.acceptBi()
  assert.equal(Buffer.from(await b.recv.readToEnd(16)).toString(), 'hello')
  const reply = b.send
  await reply.writeAll(Buffer.from('world'))
  await reply.finish()
  assert.equal(Buffer.from(await a.recv.readToEnd(16)).toString(), 'world')
  outgoing.close(0n, new Uint8Array())
})
