import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { runChildPairingCli } from '../../runtime/child-pairing-cli.ts'
import { startProductionChildRuntime } from '../../runtime/production-child.ts'
import { deriveRuntimePaths } from '../../runtime/runtime-cli.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { childLanHost, openChildBridge } from './child.ts'
import { configuredRelay, DATA_ALPN, loadEndpointKey, localAddresses, openLoopbackEndpointForTest, SHADOW_ALPN } from './endpoint.ts'
import { announceListener, listenerMarker, notifyTargetChange } from './restart.ts'
import { serveApproved } from './transport.ts'

test('LAN binding prefers the matching private subnet over an unrelated VPN', () => {
  const interfaces = [
    { internal: false, address: '10.1.2.3', netmask: '255.0.0.0' },
    { internal: false, address: '192.168.2.3', netmask: '255.255.255.0' },
    { internal: false, address: '10.2.3.4', netmask: '255.255.255.0' },
  ]
  const select = (ip: string) => childLanHost({ kind: 'iroh', endpointId: 'ab'.repeat(32), addresses: [`${ip}:1234`] }, interfaces)
  assert.equal(select('192.168.2.7'), '192.168.2.3')
  assert.equal(select('10.2.3.5'), '10.2.3.4')
  assert.equal(select('192.168.3.7'), undefined)
  assert.equal(select('127.0.0.1'), '127.0.0.1')
})

test('Iroh Child: stable identities across recovery, isolated origin, shared data connection and authenticated hints', { timeout: 20_000 }, async t => {
  const main = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: true })
  t.after(() => main.close())
  const endpointId = main.id().toString()
  const target = { kind: 'iroh', endpointId, addresses: localAddresses(main) }
  const offer = { offerId: 'test-offer', pin: '123456' }
  const irohInvitation = 'shadow-child:v2:' + Buffer.from(JSON.stringify({ version: 2, ...offer,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), transport: target })).toString('base64url')
  const keys = new Map<string, Uint8Array>()
  const keyStore = { providerId: 'test-protected', async load(id: string) { return keys.get(id) ?? null },
    async save(id: string, data: Uint8Array) { assert.equal(keys.has(id), false); keys.set(id, data) } }
  const accept = async (alpn: Uint8Array) => {
    const next = await main.acceptNext()
    assert.ok(next)
    const conn = await (await next.accept()).connect()
    assert.deepEqual(Buffer.from(conn.alpn()), Buffer.from(alpn))
    return conn
  }
  await withTempWorkspace(async dataDir => {
    const configPath = join(dataDir, 'child.json')
    const config = { version: 1, mode: 'child', dataDir, localNodeId: 'child', mainEndpoint: `iroh://${endpointId}` } as const
    await writeFile(configPath, JSON.stringify(config))
    const paths = deriveRuntimePaths(configPath, dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
    const pair = (text = irohInvitation, rePair = false) => runChildPairingCli(['--config', configPath, ...(rePair ? ['--re-pair'] : [])], (async function* () {
      yield JSON.stringify({ ...offer, displayName: 'Laptop', irohInvitation: text })
    })(), text => assert.equal(text, '{"version":1,"state":"pending"}\n'), { keyStore })
    const receive = async (reject = false) => {
      const conn = await accept(SHADOW_ALPN)
      const stream = await conn.acceptBi()
      const frame = JSON.parse(Buffer.from(await stream.recv.readToEnd(8192)).toString())
      const body = JSON.parse(frame.body)
      assert.equal(body.pin, offer.pin)
      if (reject) {
        conn.close(1n, Buffer.from('pairing interrupted'))
        return conn.remoteId().toString()
      }
      const send = stream.send
      await send.writeAll(Buffer.from(JSON.stringify({ status: 202, body: JSON.stringify({ version: 1, state: 'pending',
        pendingId: body.pendingId, requestedAt: new Date().toISOString() }) })))
      await send.finish()
      return conn.remoteId().toString()
    }
    const [peerId] = await Promise.all([receive(), pair()])
    const file = join(dataDir, 'iroh-target.v1.json')
    const binding = async () => JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(await binding(), { version: 1, nodeId: 'child', peerId, target })
    assert.equal(keys.size, 2)
    const credential = await readFile(paths.childCredentialPath, 'utf8')
    const token = 'a'.repeat(43)
    const updated = { ...target, addresses: [...target.addresses, '127.0.0.1:1'] }
    const retryText = 'shadow-child:v2:' + Buffer.from(JSON.stringify({ version: 2, ...offer,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), transport: updated })).toString('base64url')
    const pending = async (reject: boolean) => {
      const probe = await accept(DATA_ALPN)
      probe.close(1n, Buffer.from('pending'))
      assert.equal(await receive(reject), peerId)
    }
    await Promise.all([pending(true), assert.rejects(pair(retryText, true))])
    assert.deepEqual((await binding()).target, target, 'a failed presentation must preserve the known route')
    await Promise.all([pending(false), pair()])
    assert.equal(await readFile(paths.childCredentialPath, 'utf8'), credential)
    let hints: unknown = updated
    const backend = createServer(async (req, res) => {
      res.setHeader('Connection', 'close')
      if (req.url === '/nodes/v1/iroh/target') {
        assert.equal(req.headers.authorization, `ShadowDevice ${token}`)
        res.end(JSON.stringify(hints))
      } else if (req.url === '/cluster/v1/ui/session') {
        assert(req.headers['x-shadow-device-proof'])
        res.end(JSON.stringify({ version: 1, token, expiresAt: Date.now() + 60_000 }))
      } else if (req.url === '/cluster/v1/challenges' || req.url === '/cluster/v1/ui/session-challenges') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        res.end(JSON.stringify({ ...JSON.parse(Buffer.concat(chunks).toString()), challengeId: 'challenge-1',
          audience: 'ws://localhost/cluster/v1/node', nonce: 'bm9uY2U', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
      } else res.end('ok')
    })
    backend.listen(0, '127.0.0.1')
    await once(backend, 'listening')
    t.after(() => { backend.closeAllConnections(); backend.close() })
    const addr = backend.address()
    assert.ok(addr && typeof addr === 'object')
    let disconnect: () => void = () => assert.fail('expected live connection')
    const serve = async () => {
      const conn = await accept(DATA_ALPN)
      disconnect = () => conn.close(0n, Buffer.from('test disconnect'))
      assert.equal(conn.remoteId().toString(), peerId)
      return serveApproved(conn, async () => {
        const socket = createConnection({ host: '127.0.0.1', port: addr.port, allowHalfOpen: true })
        await once(socket, 'connect')
        return socket
      })
    }
    // A lost response and stale route after approval must recover from the
    // fresh invitation without consuming another offer or changing identity.
    await rm(paths.childCredentialPath)
    await writeFile(file, JSON.stringify({ ...await binding(), target: { ...target, addresses: ['127.0.0.1:1'] } }))
    hints = target
    await Promise.all([serve(), pair(retryText)])
    assert.deepEqual((await binding()).target, target, 'saved the authenticated target, not the invitation')
    assert.equal(await readFile(paths.childCredentialPath, 'utf8'), credential)
    const child = { ...config, keyStore }
    await assert.rejects(openChildBridge({ ...child, mainEndpoint: `iroh://${'aa'.repeat(32)}` }, t.signal), /does not match/)
    const bridge = await openChildBridge(child, t.signal)
    let serving = serve()
    try {
      const get = async () => (await fetch(bridge.apiBase, { signal: t.signal })).text()
      assert.deepEqual(await Promise.all([get(), get()]), ['ok', 'ok'])
      const refresh = async (replacement: unknown) => {
        hints = replacement
        bridge.offline()
        await bridge.online(async () => token)
      }
      await refresh({ ...updated, endpointId: 'ff'.repeat(32), relayUrl: 'https://relay.example.com' })
      assert.deepEqual((await binding()).target, target)
      await refresh({ ...updated, relayUrl: 'https://relay.example.com' })
      assert.equal((await binding()).target.relayUrl, 'https://relay.example.com')
      await refresh({ ...updated, endpointId: 'ff'.repeat(32) })
      assert.equal((await binding()).target.relayUrl, 'https://relay.example.com')
      await refresh(updated)
      assert.deepEqual((await binding()).target, updated)
      assert.equal(await get(), 'ok')
      disconnect()
      await serving
      serving = serve()
      // A racing stream may still see the previous connection's close.
      assert.equal(await get().catch(() => get()), 'ok')
    } finally { await bridge.close() }
    await serving
    const events = new EventEmitter()
    const ipc = Object.assign(events, { connected: true, disconnect() { this.connected = false },
      send(message: object, cb: (error: Error | null) => void) { events.emit('reply', message); cb(null) } })
    const query = async (operation: string) => {
      const reply = once(events, 'reply')
      events.emit('message', { type: 'shadow-child-control-v1', operation, id: 1 })
      return (await reply)[0].result
    }
    // Stop Main completely. While the supervisor is redialing a stale address,
    // local HTTP and desktop grants must not join or initiate a 12s dial.
    await main.close()
    let challenges = 0
    const runtime = await startProductionChildRuntime(config, paths, { keyStore, desktopChannel: ipc,
      fetchChallenge: async () => { challenges++; return new Response(null, { status: 403 }) } })
    try {
      await runtime.ready
      const ready = await query('readiness')
      assert.equal(ready.ready, true)
      assert.match(ready.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.equal((await query('status')).mainEndpoint, ready.endpoint)
      const timeout = AbortSignal.timeout(1500)
      await assert.rejects(fetch(`${ready.endpoint}/api/projects`, { signal: timeout }), { message: 'fetch failed' })
      assert.equal(await query('grant'), null)
      assert.equal(challenges, 0)
    } finally { await runtime.shutdown() }
    keys.clear()
    await assert.rejects(openChildBridge(child, t.signal), /Missing paired iroh endpoint key/)
    assert.equal(keys.size, 0)
  })
})

// Real QUIC and authorized HTTP route refresh; no external TLS or relay traffic.
test('a live Child learns the first private relay without redialing, even during an older target read', { timeout: 12_000 }, async t => {
  const { Endpoint, SecretKey } = await import('@number0/iroh')
  const main = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: true })
  t.after(() => main.close())
  const endpointId = main.id().toString()
  const target = { kind: 'iroh', endpointId, addresses: localAddresses(main) }
  const relayUrl = 'https://relay.invalid:9443'
  const keys = new Map<string, Uint8Array>()
  const keyStore = { providerId: 'test', async load(k: string) { return keys.get(k) ?? null },
    async save(k: string, v: Uint8Array) { keys.set(k, v) } }
  const peerId = SecretKey.fromBytes(await loadEndpointKey(keyStore, 'child:child', true, t.signal)).public().toString()
  const inserted = Promise.withResolvers<InstanceType<typeof Endpoint>>()
  const insert = t.mock.method(Endpoint.prototype, 'insertRelay', async function (this: InstanceType<typeof Endpoint>) {
    inserted.resolve(this)
  })
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const replaced = Promise.withResolvers<void>()
  const replacement = await openLoopbackEndpointForTest({ secretKey: main.secretKey().toBytes(), accept: true })
  t.after(() => replacement.close())
  let reads = 0
  const backend = createServer(async (req, res) => {
    if (req.url !== '/nodes/v1/iroh/target') { res.end('original workspace'); return }
    assert.equal(req.headers.authorization, 'ShadowDevice synthetic')
    const reply = ++reads === 1 ? target : { ...target, relayUrl }
    if (reads === 1) { started.resolve(); await release.promise }
    res.end(JSON.stringify(reply))
  }).listen(0, '127.0.0.1')
  t.after(() => { backend.closeAllConnections(); backend.close() })
  await once(backend, 'listening')
  const address = backend.address()
  assert(address && typeof address === 'object')
  await withTempWorkspace(async dataDir => {
    const file = join(dataDir, 'iroh-target.v1.json')
    const initial = { version: 1, nodeId: 'child', peerId, target }
    await writeFile(file, JSON.stringify(initial))
    const identity = { dataDir, keyStore, localNodeId: 'child', mainEndpoint: `iroh://${endpointId}` }
    const bridge = await openChildBridge(identity, t.signal, { supervised: true })
    const serving = (async () => {
      const incoming = await main.acceptNext()
      assert(incoming)
      const conn = await (await incoming.accept()).connect()
      assert.equal(conn.remoteId().toString(), peerId)
      await announceListener(conn, listenerMarker())
      void started.promise.then(() => { notifyTargetChange(conn); release.resolve() })
      void replaced.promise.then(() => notifyTargetChange(conn))
      await serveApproved(conn, async () => {
        const socket = createConnection({ host: '127.0.0.1', port: address.port, allowHalfOpen: true })
        await once(socket, 'connect')
        return socket
      })
    })()
    try {
      await bridge.connect()
      await bridge.online(async () => 'synthetic')
      const endpoint = await inserted.promise
      // The mock resolves inside insertRelay, before its caller commits the map.
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(configuredRelay(endpoint), relayUrl)
      assert.deepEqual(insert.mock.calls[0].arguments, [{ url: relayUrl + '/', quicPort: 7842 }])
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...initial, target: { ...target, relayUrl } })
      assert.equal(await (await fetch(bridge.apiBase, { signal: t.signal })).text(), 'original workspace')
      assert.equal(reads, 2)
      // A second notice on the same live connection updates the port even
      // though the LAN restart probe stopped after the first relay arrived.
      target.addresses = localAddresses(replacement)
      replaced.resolve()
      const { setTimeout: delay } = await import('node:timers/promises')
      while (JSON.parse(await readFile(file, 'utf8')).target.addresses[0] !== target.addresses[0]) {
        await delay(10, undefined, { signal: t.signal })
      }
      assert.equal(reads, 3)
      assert.equal(insert.mock.callCount(), 1)
      assert.equal(await (await fetch(bridge.apiBase, { signal: t.signal })).text(), 'original workspace')
      // Start from the saved route, not QUIC's possibly still live cached connection.
      await bridge.close()
      await serving
      const { EndpointBuilder, RelayMode } = await import('@number0/iroh')
      const mode = EndpointBuilder.prototype.relayMode
      t.mock.method(EndpointBuilder.prototype, 'relayMode', function (this: InstanceType<typeof EndpointBuilder>) {
        return mode.call(this, RelayMode.disabled())
      })
      const restarted = await openChildBridge(identity, t.signal, { supervised: true })
      try {
        const [conn] = await Promise.all([replacement.acceptNext().then(async incoming => (await incoming!.accept()).connect()),
          restarted.connect()])
        assert.equal(conn.remoteId().toString(), peerId)
        conn.close(0n, Buffer.alloc(0))
      } finally { await restarted.close() }
    } finally { release.resolve(); await bridge.close(); await serving }
  })
})
