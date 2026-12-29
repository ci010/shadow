import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import tls from 'node:tls'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ConfigSchema } from '../../config/schema.ts'
import { FolderRegistry } from '../../folders/registry.ts'
import { startProjectHost } from './host.ts'
import { readFile, writeFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { DATA_ALPN, openLoopbackEndpointForTest } from '../../network/iroh/endpoint.ts'
import { Hono } from 'hono'
import { createMainCluster } from '../../cluster/main-cluster.ts'
import { InMemoryRegistrySnapshotAdapter } from '../../cluster/persistence.ts'
import { folderFixture } from '../../folders/test-fixtures.ts'
import { GatewayClientAddressRegistry } from '../../gateway/server.ts'
import { parseIrohInvitation } from '../../network/iroh/admission.ts'
import { MainIrohNetwork } from './iroh-network.ts'

const route = '/nodes/v1/iroh'
const store = () => {
  const keys = new Map<string, Uint8Array>()
  return { keys, providerId: 'test-only', async load(id: string) { return keys.get(id) ?? null },
    async save(id: string, bytes: Uint8Array) { assert(!keys.has(id)); keys.set(id, bytes) } }
}
async function start(directory: string, keyStore: ReturnType<typeof store>) {
  const app = new Hono()
  let invalidated = 0
  const owner = async (req: Request) => req.headers.get('authorization') === 'Bearer synthetic'
  const network = new MainIrohNetwork({ app, directory, overrides: { host: '127.0.0.1', keyStore },
    addresses: new GatewayClientAddressRegistry(), owner, viewer: req => req.headers.get('authorization') === 'ShadowDevice test',
    guard: () => new Response(null, { status: 404 }), invalidate: () => invalidated++ })
  const cluster = await createMainCluster({ irohPairing: network.pairing, snapshotAdapter: new InMemoryRegistrySnapshotAdapter(),
    localHello: { protocolMajor: 1, protocolMinor: 0, implementationVersion: 'test', features: [] },
    clientKey: () => 'localhost', authorizeOfferCreation: owner })
  for (const plugin of [...cluster.plugins, network.plugin()]) plugin(app)
  await network.init(cluster)
  const put = (body: unknown, authorization = 'Bearer synthetic') => app.request(route, { method: 'PUT',
    headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const close = async () => { await network.shutdown(); await cluster.closeNodeConnections() }
  // Node runs t.after hooks in registration order. Dispose relay journals
  // before folderFixture tries to unlink the SQLite files on Windows.
  return { network, put, app, close, [Symbol.asyncDispose]: close, invalidated: () => invalidated }
}

test('Iroh is opt-in, rejects delegated writes and invalid origins, persists identity across disable and restart', async t => {
  const { root } = await folderFixture(t)
  const keyStore = store()
  const first = await start(root, keyStore)
  t.after(first.close)
  assert.equal(first.network.state().state, 'disabled')
  assert.equal((await first.app.request(route)).status, 401)
  assert.equal((await first.put({ enabled: true }, 'ShadowDevice test')).status, 401)
  assert.equal((await first.app.request(`${route}/target`, { headers: { authorization: 'ShadowDevice test' } })).status, 401)
  for (const value of [{}, { enabled: true, url: 'x' }, { enabled: true, relayUrl: 'https://relay.invalid' },
    ...['http://example.com', 'https://relay.iroh.network', 'https://user:pwd@relay.invalid', 'https://example.com/api',
      'https://relay.invalid:8443', 'https://relay.invalid:9444', 'https://relay.invalid:9443#']
      .map(relayUrl => ({ enabled: true, adminToken: 'z'.repeat(40), relayUrl }))]) {
    const res = await first.put(value)
    assert.equal(res.status, 400)
    assert(!JSON.stringify(await res.json()).includes('zzz'))
  }
  assert.equal((await first.put({ enabled: true, payload: 'z'.repeat(3000) })).status, 413)
  assert.equal(keyStore.keys.size, 0)
  const response = await first.put({ enabled: true })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const active = first.network.target()!
  assert.match(active.endpointId, /^[a-f0-9]{64}$/)
  assert.match(active.addresses[0], /^127\.0\.0\.1:\d+$/)
  assert.equal(active.relayUrl, undefined)
  const offer = () => first.app.request('/pair/v2/offers', { method: 'POST', headers: { authorization: 'Bearer synthetic' } })
  assert.deepEqual(parseIrohInvitation((await (await offer()).json()).invitation).transport, active)
  assert.equal((await first.put({ enabled: false })).status, 200)
  assert.equal(first.invalidated(), 1)
  assert.equal((await offer()).status, 503)
  assert.equal(first.network.target(), undefined)
  assert.equal((await first.put({ enabled: true })).status, 200)
  assert.equal(first.network.target()?.endpointId, active.endpointId)
  await first.close()
  const second = await start(root, keyStore)
  t.after(second.close)
  assert.equal(second.network.target()?.endpointId, active.endpointId)
  assert.match(second.network.target()!.addresses[0], /^127\.0\.0\.1:\d+$/)
  assert.equal(keyStore.keys.size, 1)
  const filename = join(root, 'iroh-network.v1.json')
  const saved = await readFile(filename, 'utf8')
  assert(!saved.includes('iroh-v1:'))
  await second.close()
  keyStore.keys.clear()
  const missing = await start(root, keyStore)
  t.after(missing.close)
  assert.equal(missing.network.state().state, 'error')
  assert.equal((await missing.put({ enabled: true })).status, 503)
  assert.equal(keyStore.keys.size, 0)
  assert.equal(await readFile(filename, 'utf8'), saved)
  await missing.close()
})

test('first relay is staged on the live LAN listener and announced only after roster retry and native readiness', { timeout: 15_000 }, async t => {
  const { root } = await folderFixture(t)
  const keys = store()
  await using instance = await start(root, keys)
  const { network, put } = instance
  assert.equal((await put({ enabled: true })).status, 200)
  const active = network['runtime']!
  const { endpoint, gateway, controller } = active
  const lan = network.target()!
  const relayUrl = 'https://relay.invalid'
  const request = { enabled: true, relayUrl, adminToken: 'synthetic'.repeat(5) }
  const filename = join(root, 'iroh-network.v1.json')
  const connected = [{ url: relayUrl + '/', isConnected: true }]
  const { EndpointBuilder } = await import('@number0/iroh')
  const closed = t.mock.fn(async () => {})
  // Exercise check/reserve/redeem/cancel but never bind a real relay endpoint.
  t.mock.method(EndpointBuilder.prototype, 'bind', async () => ({ online: async () => {}, homeRelayStatus: () => connected, close: closed }))
  const insert = t.mock.method(endpoint, 'insertRelay', async () => {})
  const remove = t.mock.method(endpoint, 'removeRelay', async () => true)
  let online = false
  const status = t.mock.method(endpoint, 'homeRelayStatus', () => online ? connected : [])
  let probeFails = true
  const revisions: number[] = []
  const persisted: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (probeFails) throw new Error('Synthetic probe failure')
    if (url.endsWith('/sync')) {
      revisions.push(JSON.parse(String(init.body)).revision)
      persisted.push(await readFile(filename, 'utf8'))
      if (revisions.length === 1) throw new Error('lost sync response')
    }
    return Response.json({ ok: true })
  })
  const node = { nodeId: 'child', irohEndpointId: 'a'.repeat(64), state: 'approved' }
  const nodes = t.mock.method(network['cluster']!.registry, 'listNodes', () => [node])
  const close = t.mock.fn()
  const openUni = t.mock.fn(async () => ({ writeAll: async () => {}, finish: async () => {} }))
  const conn = { remoteId: () => node.irohEndpointId, closed: () => new Promise(() => {}), close, paths: () => [], openUni } as unknown as import('@number0/iroh').Connection
  controller.trackApproved(conn, node.nodeId)
  network['peers'].set(conn, node.nodeId)
  assert.equal((await put(request)).status, 503)
  assert.equal(insert.mock.callCount(), 0)
  probeFails = false
  t.mock.method(network, 'save' as never, async () => { throw new Error('disk full') }, { times: 1 })
  assert.equal((await put(request)).status, 503)
  assert.deepEqual(remove.mock.calls[0].arguments, [relayUrl + '/'])
  assert.equal(revisions.length, 0)
  assert.deepEqual(network.target(), lan)
  assert.equal((await put(request)).status, 200)
  assert.equal(closed.mock.callCount(), 2)
  assert.equal(network.state().relayState, 'error')
  assert.deepEqual(revisions, [1])
  assert.equal(JSON.parse(persisted[0]).relay.pending, true)
  assert(!persisted[0].includes(request.adminToken))
  assert.deepEqual(network.target(), lan)
  assert.equal(openUni.mock.callCount(), 0)
  // The controller owns backoff. A successful autonomous retry must clear
  // the error without another PUT, but not publish an unconnected route.
  while (controller.status !== 'idle') await delay(10, undefined, { signal: t.signal })
  assert.deepEqual(revisions, [1, 2])
  assert.equal(network.state().relayState, 'connecting')
  status.mock.mockImplementationOnce(() => [{ url: relayUrl, isConnected: false, authDeniedReason: 'not yet admitted' }])
  network['refresh']()
  await network['operation']
  await active.checking
  assert.deepEqual(revisions, [1, 2, 3], 'denial repairs the roster without removing the live map entry')
  assert.equal(remove.mock.callCount(), 1)
  assert.equal(insert.mock.callCount(), 2)
  assert.deepEqual(network.target(), lan)
  const offer = await instance.app.request('/pair/v2/offers', { method: 'POST', headers: { authorization: 'Bearer synthetic' } })
  assert.deepEqual(parseIrohInvitation((await offer.json()).invitation).transport, lan)
  online = true
  network['refresh']()
  await network['operation']
  assert.equal(network.state().relayState, 'online')
  assert.deepEqual(network.target(), { ...lan, relayUrl })
  assert.equal(JSON.parse(await readFile(filename, 'utf8')).relay.pending, undefined)
  // Retrying a successful PUT must not repeat the probe or rebuild the listener.
  t.mock.method(keys, 'load', async () => null, { times: 1 })
  assert.equal((await put(request)).status, 503)
  assert.equal((await put(request)).status, 200)
  assert.equal(closed.mock.callCount(), 2)
  assert.equal(insert.mock.callCount(), 2)
  online = false
  network['refresh']()
  await network['operation']
  assert.equal(network.target()?.relayUrl, relayUrl)
  assert.equal(openUni.mock.callCount(), 1)
  assert.equal(network['runtime']!.endpoint, endpoint)
  assert.equal(network['runtime']!.gateway, gateway)
  assert.equal(network['runtime']!.controller, controller)
  assert.equal(instance.invalidated(), 0)
  assert.equal(close.mock.callCount(), 0)
  nodes.mock.mockImplementation(() => [])
  await controller.reconcile()
  assert.equal(close.mock.callCount(), 1)
})

test('pending hot relay survives restart without publishing or advancing past a roster conflict', async t => {
  const { root } = await folderFixture(t)
  const keys = store()
  await using first = await start(root, keys)
  assert.equal((await first.put({ enabled: true })).status, 200)
  const { EndpointBuilder, RelayMode } = await import('@number0/iroh')
  const relayUrl = 'https://relay.invalid'
  const homeRelayStatus = () => [{ url: relayUrl, isConnected: true }]
  const revisions: number[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/sync')) return Response.json({ ok: true })
    revisions.push(JSON.parse(String(init.body)).revision)
    return Response.json({ ok: false }, { status: 409 })
  })
  const active = first.network['runtime']!
  t.mock.method(active.endpoint, 'insertRelay', async () => {})
  t.mock.method(active.endpoint, 'homeRelayStatus', homeRelayStatus)
  t.mock.method(EndpointBuilder.prototype, 'bind', async () => ({ homeRelayStatus, online: async () => {}, close: async () => {} }), { times: 1 })
  assert.equal((await first.put({ enabled: true, relayUrl, adminToken: 'synthetic'.repeat(5) })).status, 200)
  assert.equal((await first.put({ enabled: true })).status, 200)
  assert.equal(first.network.target()?.relayUrl, undefined)
  assert.equal(active.controller.status, 'conflict')
  assert.equal(first.invalidated(), 0)
  assert.deepEqual(revisions, [1])
  await first.close()
  // Force the restored listener to stay loopback-only even with saved relay settings.
  const mode = EndpointBuilder.prototype.relayMode
  t.mock.method(EndpointBuilder.prototype, 'relayMode', function (this: InstanceType<typeof EndpointBuilder>) {
    return mode.call(this, RelayMode.disabled())
  })
  await using restored = await start(root, keys)
  const listener = restored.network['runtime']!
  t.mock.method(listener.endpoint, 'homeRelayStatus', homeRelayStatus)
  await listener.checking
  restored.network['refresh']()
  await restored.network['operation']
  assert.equal(listener.controller.status, 'conflict')
  assert.equal(restored.network.target()!.relayUrl, undefined)
  assert.deepEqual(revisions, [1, 1])
})

test('restored admin credential completes pending relay publication on the existing LAN endpoint', async t => {
  const { root } = await folderFixture(t)
  const keys = store()
  const first = await start(root, keys)
  try { assert.equal((await first.put({ enabled: true })).status, 200) } finally { await first.close() }
  const filename = join(root, 'iroh-network.v1.json')
  const settings = JSON.parse(await readFile(filename, 'utf8'))
  const relay = { url: 'https://relay.invalid', slot: `iroh-admin-${crypto.randomUUID()}`, pending: true }
  await writeFile(filename, JSON.stringify({ ...settings, relay }))
  await using live = await start(root, keys)
  const active = live.network['runtime']!
  assert.equal(live.network.state().relayState, 'error')
  assert.equal(live.network.target()?.relayUrl, undefined)
  assert.equal((await live.put({ enabled: true })).status, 503)
  assert.equal(live.invalidated(), 0)
  t.mock.method(active.endpoint, 'insertRelay', async () => {})
  t.mock.method(active.endpoint, 'homeRelayStatus', () => [{ url: relay.url, isConnected: true }])
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  await keys.save(relay.slot, Buffer.from('synthetic'.repeat(5)))
  assert.equal((await live.put({ enabled: true })).status, 200)
  assert.equal(live.network.target()?.relayUrl, relay.url)
  assert.equal(live.network['runtime'], active)
  assert.equal(live.invalidated(), 0)
})

test('fixed-host transient bind and accept failures recover the original endpoint without rereading credentials', { timeout: 15_000 }, async t => {
  const { root } = await folderFixture(t)
  const keys = store()
  const provision = await start(root, keys)
  try { assert.equal((await provision.put({ enabled: true })).status, 200) } finally { await provision.close() }
  const id = provision.network.state().endpointId
  const reads = t.mock.method(keys, 'load')
  const { EndpointBuilder } = await import('@number0/iroh')
  const bind = t.mock.method(EndpointBuilder.prototype, 'bind', async () => {
    throw Object.assign(new Error('Synthetic network outage'), { code: 'EADDRNOTAVAIL' })
  }, { times: 2 })
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const instance = await start(root, keys)
  t.after(instance.close)
  const { network } = instance
  async function tick(ms: number) {
    t.mock.timers.tick(ms)
    await network['operation']
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(network.state().state, 'error')
  await tick(5000)
  assert.equal(bind.mock.callCount(), 2)
  await tick(5000)
  assert.equal(network.state().state, 'error')
  await tick(5000)
  assert.equal(network.target()?.endpointId, id)
  const active = network['runtime']!
  const firstChange = Promise.withResolvers<void>()
  const changed = t.mock.method(active.endpoint, 'networkChange', async () => {})
  changed.mock.mockImplementationOnce(() => firstChange.promise)
  const stopDiscovery = t.mock.method(active, 'stopDiscovery')
  const overrides = network['options'].overrides!
  // Simulate an absent interface without ever falling back to a real LAN.
  Object.assign(overrides, { host: '' })
  await tick(5000)
  assert.equal(network['runtime'], active)
  Object.assign(overrides, { host: '127.0.0.1' })
  await tick(5000)
  await tick(5000)
  assert.equal(changed.mock.callCount(), 1)
  firstChange.reject(new Error('Transient change failure'))
  await tick(0)
  assert.equal(stopDiscovery.mock.callCount(), 0)
  await tick(5000)
  assert.equal(changed.mock.callCount(), 2)
  assert.equal(stopDiscovery.mock.callCount(), 1)
  const responder = active.stopDiscovery
  assert.notEqual(responder, stopDiscovery)
  await tick(60_000)
  assert.equal(changed.mock.callCount(), 2)
  assert.equal(active.stopDiscovery, responder)
  assert.equal(network['runtime'], active)
  // Real native acceptNext ends when its underlying UDP endpoint closes.
  await active.endpoint.close()
  while (network.enabled) await delay(5, undefined, { signal: t.signal })
  await tick(5000)
  assert.equal(network.target()?.endpointId, id)
  assert.notEqual(network['runtime'], active)
  assert.equal(instance.invalidated(), 1)
  assert.equal(reads.mock.callCount(), 1)
  assert.equal(keys.keys.size, 1)
  await network['runtime']!.endpoint.close()
  while (network.enabled) await delay(5, undefined, { signal: t.signal })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const realBind = EndpointBuilder.prototype.bind
  t.mock.method(EndpointBuilder.prototype, 'bind', async function (this: InstanceType<typeof EndpointBuilder>) {
    entered.resolve()
    await release.promise
    return realBind.call(this)
  })
  const retrying = tick(10_000)
  await entered.promise
  const cancelled = once(network['recovering']!.signal, 'abort', { signal: t.signal })
  const disabling = instance.put({ enabled: false })
  try { await cancelled } finally { release.resolve() }
  await retrying
  assert.equal((await disabling).status, 200)
  assert.equal(instance.invalidated(), 2, 'do not publish a stale listener before disabling')
  await tick(120_000)
  assert.equal(network.state().state, 'disabled')
  assert.equal(reads.mock.callCount(), 1)
})

test('a failed listener still reconciles the relay roster and receives rejected tickets', async t => {
  const { root } = await folderFixture(t)
  const keys = store()
  const provision = await start(root, keys)
  try { assert.equal((await provision.put({ enabled: true })).status, 200) } finally { await provision.close() }
  const path = join(root, 'iroh-network.v1.json')
  const settings = JSON.parse(await readFile(path, 'utf8'))
  settings.relay = { url: 'https://relay.invalid', slot: `iroh-admin-${crypto.randomUUID()}` }
  await keys.save(settings.relay.slot, Buffer.from('x'.repeat(40)))
  await writeFile(path, JSON.stringify(settings))
  const { EndpointBuilder } = await import('@number0/iroh')
  t.mock.method(EndpointBuilder.prototype, 'bind', async () => { throw new Error('ENETDOWN') })
  let status = 200
  const sent = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }, { status }))
  const instance = await start(root, keys)
  try {
    assert.equal(instance.network.state().state, 'error')
    const controller = instance.network['suspended']!
    await controller.reconcile()
    const rejected = t.mock.method(controller.pairing, 'rejected')
    instance.network.pairing.rejected('a'.repeat(64))
    assert.equal(rejected.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(String(sent.mock.calls[0].arguments[1]?.body)).endpoints, [settings.id])
    status = 503
    await assert.rejects(controller.reconcile())
    assert.equal(instance.network.state().relayState, 'error')
    const disable = () => instance.put({ enabled: false })
    assert.equal((await disable()).status, 200)
    const withdrawal = instance.network['suspended']!
    await assert.rejects(withdrawal.reconcile())
    assert.equal(instance.network.state().state, 'disabled')
    assert.equal(instance.network.state().relayState, 'error')
    const reads = t.mock.method(keys, 'load')
    status = 200
    assert.equal((await (await disable()).json()).relayState, 'disabled')
    assert.equal(withdrawal.status, 'idle')
    assert.deepEqual(JSON.parse(String(sent.mock.calls.at(-1)!.arguments[1]?.body)).endpoints, [])
    status = 409
    await assert.rejects(withdrawal.reconcile())
    assert.equal(withdrawal.status, 'conflict')
    const attempts = sent.mock.callCount()
    assert.equal((await (await disable()).json()).relayState, 'error')
    assert.equal(sent.mock.callCount(), attempts)
    assert.equal(reads.mock.callCount(), 0)
  } finally { await instance.close() }
  assert.equal(instance.network['recovery'], undefined)
})

test('only a transient endpoint bind failure schedules recovery', async t => {
  const { root } = await folderFixture(t)
  const keys = store()
  const provision = await start(root, keys)
  try { assert.equal((await provision.put({ enabled: true })).status, 200) } finally { await provision.close() }
  const { EndpointBuilder } = await import('@number0/iroh')
  t.mock.method(EndpointBuilder.prototype, 'bind', async () => { throw new Error('Permission denied') })
  const denied = await start(root, keys)
  try {
    assert.equal(denied.network.state().state, 'error')
    assert.equal(denied.network['recovery'], undefined)
  } finally { await denied.close() }
  t.mock.method(keys, 'load', async () => { throw new Error('ENETDOWN') })
  const unavailable = await start(root, keys)
  try {
    assert.equal(unavailable.network.state().state, 'error')
    assert.equal(unavailable.network['recovery'], undefined)
  } finally { await unavailable.close() }
})

test('corrupt Iroh settings stay visible and cannot mint a replacement identity', async t => {
  const { root } = await folderFixture(t)
  const path = join(root, 'iroh-network.v1.json')
  await writeFile(path, '{')
  const keyStore = store()
  const instance = await start(root, keyStore)
  t.after(instance.close)
  assert.equal(instance.network.state().state, 'error')
  assert.equal((await instance.put({ enabled: true })).status, 503)
  assert.equal(await readFile(path, 'utf8'), '{')
  assert.equal(keyStore.keys.size, 0)
})

for (const outcome of ['restore', 'failure', 'shutdown'] as const) {
  test(`local Project readiness is independent of a blocked Iroh key store: ${outcome}`, { timeout: 15_000 }, async t => {
    const { root, workspace } = await folderFixture(t)
    const keys = store()
    const provision = await start(root, keys)
    let original: string
    try {
      const grant = await provision.put({ enabled: true })
      assert.equal(grant.status, 200)
      original = (await grant.json()).endpointId
    } finally { await provision.close() }
    const configPath = join(root, 'iroh-network.v1.json')
    const saved = await readFile(configPath, 'utf8')
    const address = '127.0.0.1'
    const reservation = createServer().listen(0, address)
    await once(reservation, 'listening')
    const addr = reservation.address()
    assert(addr && typeof addr !== 'string')
    await new Promise<void>(resolve => reservation.close(() => resolve()))
    const launchCredential = 'synthetic-iroh-host-restore'
    const entered = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<void>()
    const projectStopped = Promise.withResolvers<void>()
    let reads = 0, writes = 0, drained = false
    const starting = startProjectHost(ConfigSchema.parse({ agent: { workspace }, channels: {}, mcp: {} }), {
      clusterSnapshotPath: join(root, 'registry.v1.json'), localExecutor: false,
      gateway: { launchCredential, host: address, port: addr.port },
      iroh: { host: address, keyStore: {
        providerId: keys.providerId,
        async load(key, signal) {
          reads++
          entered.resolve(signal)
          // Simulate a platform helper that takes time to exit after cancellation.
          try {
            await release.promise
            if (outcome === 'failure') throw new Error('Synthetic store unavailable')
            return await keys.load(key)
          } finally { drained = true }
        },
        async save() { writes++; throw new Error('Unexpected key creation') },
      } },
    }, async (_, deps) => {
      const lease = deps.realtimeHub!.registerProject(deps.project.id)
      return { app: new Hono().get('/api/fixture', c => c.json({ ok: true })),
        folders: new FolderRegistry(deps.home), ready: Promise.resolve(),
        updateConfig() {}, async shutdown() { lease.close(); projectStopped.resolve() } }
    })
    const timeout = AbortSignal.timeout(8000)
    const request = (path: string, method = 'GET', body?: unknown) => fetch(`http://${address}:${addr.port}${path}`, {
      headers: { authorization: `Bearer ${launchCredential}`, 'content-type': 'application/json' },
      signal: timeout, method, body: JSON.stringify(body),
    })
    const status = async () => {
      const response = await request(route)
      assert.equal(response.status, 200)
      return response.json() as Promise<{ enabled: boolean; state: string; endpointId: string; addresses: string[] }>
    }
    // Release on a failed readiness barrier too, so a regression cannot strand the host.
    timeout.addEventListener('abort', () => release.resolve(), { once: true })
    try {
      const [host, keySignal] = await Promise.all([starting, entered.promise])
      await host.ready
      assert.equal((await request('/local/v1/readiness')).status, 200)
      assert.deepEqual(await (await request('/projects/default/api/fixture')).json(), { ok: true })
      const pending = await status()
      assert.equal(pending.state, 'starting')
      assert.equal(pending.enabled, true)
      assert.deepEqual(pending.addresses, [])
      assert.equal(pending.endpointId, original)
      assert.equal((await request('/pair/v2/offers', 'POST')).status, 503)
      const conflict = await request(route, 'PUT', { enabled: false })
      assert.equal(conflict.status, 409)
      assert.deepEqual(await conflict.json(), { error: 'iroh_starting' })
      assert.equal(drained, false)
      if (outcome === 'shutdown') {
        let stopped = false
        const stopping = host.shutdown()
        assert.equal(host.shutdown(), stopping)
        const shutdown = stopping.then(() => { stopped = true })
        assert.equal(keySignal.aborted, true)
        await projectStopped.promise
        assert.equal(drained, false, 'the Project must close before the key helper exits')
        assert.equal((await request('/projects/default/api/fixture')).status, 503)
        assert.equal(stopped, false)
        release.resolve()
        await shutdown
        assert.equal(drained, true)
        assert.equal(await readFile(configPath, 'utf8'), saved)
      } else {
        release.resolve()
        let current = await status()
        while (current.state === 'starting') {
          await delay(10, undefined, { signal: timeout })
          current = await status()
        }
        assert.equal(current.state, outcome === 'restore' ? 'listening' : 'error')
        assert.equal(current.endpointId, original)
        assert.equal((await request('/pair/v2/offers', 'POST')).status, outcome === 'restore' ? 201 : 503)
        assert.equal((await request('/local/v1/readiness')).status, 200)
        if (outcome === 'failure') assert.equal(await readFile(configPath, 'utf8'), saved)
      }
      assert.equal(reads, 1)
      assert.equal(writes, 0)
    } finally {
      release.resolve()
      await (await starting).shutdown()
    }
  })
}


function relayProbe(t: TestContext) {
  let mode: 'offline' | 'ok' | 'hold' = 'offline'
  const started = Promise.withResolvers<EventEmitter>()
  const destroy = t.mock.fn()
  const connect = t.mock.method(tls, 'connect', () => {
    const socket = Object.assign(new EventEmitter(), { authorized: true, destroy })
    started.resolve(socket)
    queueMicrotask(() => {
      if (mode === 'offline') socket.emit('error', new Error('private-dns-error'))
      if (mode === 'ok') socket.emit('secureConnect')
    })
    return socket
  })
  return { connect, destroy, started: started.promise, online() { mode = 'ok' }, hold() { mode = 'hold' } }
}

async function restoredRelay(t: TestContext) {
  const { root } = await folderFixture(t)
  const keys = store()
  const first = await start(root, keys)
  try { assert.equal((await first.put({ enabled: true })).status, 200) } finally { await first.close() }
  const file = join(root, 'iroh-network.v1.json')
  const settings = JSON.parse(await readFile(file, 'utf8'))
  const relay = { url: 'https://relay.invalid:9443', slot: `iroh-admin-${crypto.randomUUID()}` }
  await keys.save(relay.slot, Buffer.from('synthetic'.repeat(5)))
  await writeFile(file, JSON.stringify({ ...settings, relay }))
  const { EndpointBuilder, RelayMode } = await import('@number0/iroh')
  const mode = EndpointBuilder.prototype.relayMode
  t.mock.method(EndpointBuilder.prototype, 'relayMode', function (this: InstanceType<typeof EndpointBuilder>) {
    return mode.call(this, RelayMode.disabled())
  })
  let conflict = false
  const revisions: number[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(url.endsWith('/sync'))
    revisions.push(JSON.parse(String(init.body)).revision)
    return Response.json({ ok: !conflict }, { status: conflict ? 409 : 200 })
  })
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const live = await start(root, keys)
  const { network } = live
  const active = network['runtime']!
  await active.checking
  const saved = await readFile(file, 'utf8')
  const logs = t.mock.method(console, 'info', () => {})
  const url = relay.url + '/'
  const status = t.mock.method(active.endpoint, 'homeRelayStatus', () => [] as object[])
  const insert = t.mock.method(active.endpoint, 'insertRelay', async () => {})
  const remove = t.mock.method(active.endpoint, 'removeRelay', async () => true)
  const reads = t.mock.method(keys, 'load')
  async function tick(ms = 5000) {
    t.mock.timers.tick(ms)
    await network['operation']
    await active.checking
  }
  return { ...live, active, saved, file, relay, url, logs, status, insert, remove, reads, tick, revisions,
    probe: relayProbe(t), conflict: () => { conflict = true } }
}

test('published relay recovers after an offline restore without replacing the listener or losing the pinned hint', { timeout: 15_000 }, async t => {
  await using live = await restoredRelay(t)
  const { network, active, saved, file, relay, url, logs, status, insert, remove, reads, tick, revisions } = live
  const restored = revisions.slice()
  const next = restored.at(-1)! + 1
  assert.equal(network.state().relayConnection, 'unselected')
  assert.equal(network.state().relayRoster, 'ready')
  assert.equal(network.state().relayPublished, true)
  await tick()
  assert.equal(insert.mock.callCount(), 0)
  insert.mock.mockImplementationOnce(async () => { throw new Error('report unavailable') })
  await tick()
  assert.equal(insert.mock.callCount(), 1)
  await tick()
  assert.equal(insert.mock.callCount(), 1, 'bounded backoff')
  await tick()
  assert.equal(insert.mock.callCount(), 2)
  assert.deepEqual(insert.mock.calls[1].arguments, [{ url, quicPort: 7842 }])
  status.mock.mockImplementation(() => [{ url, isConnected: true }])
  await tick()
  assert.equal(network.state().relayState, 'online')
  status.mock.mockImplementation(() => [{ url, isConnected: false, lastError: 'private-error' }])
  await tick(20_000)
  assert.equal(network.state().relayConnection, 'disconnected')
  assert.equal(network.state().relayState, 'connecting')
  status.mock.mockImplementation(() => [{ url, isConnected: false, isProtocolIncompatible: true }])
  await tick(15_000)
  assert.equal(network.state().relayState, 'error')
  assert.deepEqual(revisions, restored, 'ordinary failures are handled by Iroh, not by rewriting the roster')
  status.mock.mockImplementation(() => [{ url, isConnected: false, authDeniedReason: 'private-reason' }])
  await tick()
  assert.equal(network.state().relayConnection, 'denied')
  assert.deepEqual(revisions, [...restored, next])
  await tick()
  assert.deepEqual(revisions, [...restored, next])
  status.mock.mockImplementation(() => [{ url, isConnected: true }])
  await tick()
  assert.equal(network.state().relayState, 'online')
  network['sync'](active)
  assert.equal(network.state().relayRoster, 'syncing')
  assert.equal(network.state().relayState, 'online', 'routine roster refresh does not mask live data transport')
  await active.checking
  live.conflict()
  status.mock.mockImplementation(() => [{ url, isConnected: false, authDeniedReason: 'private-reason' }])
  await tick()
  await tick(30_000)
  assert.equal(network.state().relayRoster, 'conflict')
  assert.deepEqual(revisions, [...restored, next, next + 1, next + 2])
  assert.equal(insert.mock.callCount(), 2)
  assert.equal(remove.mock.callCount(), 0)
  assert.equal(reads.mock.callCount(), 0)
  assert.equal(network['runtime'], active)
  assert.equal(live.invalidated(), 0)
  assert.equal(network.target()?.relayUrl, relay.url)
  assert.equal(await readFile(file, 'utf8'), saved)
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(c => c.arguments)), /private-|relay\.invalid|https:|synthetic/)
  assert.doesNotMatch(JSON.stringify(network.state()), /private-/)
})


test('cold relay setup does not advertise a temporary probe as Main registration', async t => {
  const { root } = await folderFixture(t)
  await using live = await start(root, store())
  const { EndpointBuilder, RelayMode, Endpoint } = await import('@number0/iroh')
  const mode = EndpointBuilder.prototype.relayMode
  t.mock.method(EndpointBuilder.prototype, 'relayMode', function (this: InstanceType<typeof EndpointBuilder>) {
    return mode.call(this, RelayMode.disabled())
  })
  const url = 'https://cold.invalid'
  const ready = [{ url: url + '/', isConnected: true }]
  t.mock.method(EndpointBuilder.prototype, 'bind', async () => ({ homeRelayStatus: () => ready,
    online: async () => {}, close: async () => {} }), { times: 1 })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const status = t.mock.method(Endpoint.prototype, 'homeRelayStatus', () => [{ url: 'https://other.invalid', isConnected: true }])
  const result = await live.put({ enabled: true, relayUrl: url, adminToken: 'synthetic'.repeat(5) })
  assert.equal(result.status, 200)
  assert.equal(live.network.state().relayConnection, 'unselected')
  assert.equal(live.network.state().relayPublished, false)
  assert.equal(live.network.target()?.relayUrl, undefined)
  status.mock.mockImplementation(() => ready)
  live.network['refresh']()
  await live.network['operation']
  assert.equal(live.network.state().relayState, 'online')
  assert.equal(live.network.target()?.relayUrl, url)
})


for (const duplicate of [false, true]) test(`stalled home recovery keeps a direct Child until ${duplicate ? 'duplicate registration' : 'normal close'}`, { timeout: 15_000 }, async t => {
  await using live = await restoredRelay(t)
  const { active, network, status, url, tick, logs } = live
  const { Endpoint, SecretKey } = await import('@number0/iroh')
  const old = active.endpoint
  const before = network.target()!
  const child = await openLoopbackEndpointForTest({ secretKey: SecretKey.generate().toBytes(), accept: false })
  t.after(() => child.close())
  const node = { nodeId: 'lan', state: 'approved', irohEndpointId: child.id().toString() }
  const registry = network['cluster']!.registry
  t.mock.method(registry, 'listNodes', () => [node])
  t.mock.method(registry, 'getApprovedNodes', () => [node])
  const conn = await child.connect(old.addr(), DATA_ALPN)
  const notice = async () => Buffer.from(await (await conn.acceptUni()).readToEnd(128)).toString()
  assert.match(await notice(), /^shadow\/listener\/1:/)
  const ready = [{ url, isConnected: true }]
  status.mock.mockImplementation(() => ready)
  await tick()
  const online = t.mock.method(Endpoint.prototype, 'online', async () => {})
  const candidate = t.mock.method(Endpoint.prototype, 'homeRelayStatus', () => [{ url: 'https://other.invalid/', isConnected: true }])
  status.mock.mockImplementation(() => [{ url, isConnected: false, lastError: 'DNS private-error' }])
  await tick(15_000)
  for (let i = 0; i < 11; i++) {
    status.mock.mockImplementation(() => [{ url, isConnected: false, lastError: i % 2 ? 'DNS private-error' : undefined }])
    await tick()
  }
  assert.equal(online.mock.callCount(), 0)
  await tick()
  assert.equal(online.mock.callCount(), 1)
  assert.equal((online.mock.calls[0].this as InstanceType<typeof Endpoint>).isClosed(), true)
  assert.deepEqual(network.target(), before, 'wrong home must not replace Main')
  assert.equal(await readFile(live.file, 'utf8'), live.saved)
  await tick(25_000)
  assert.equal(online.mock.callCount(), 1)
  candidate.mock.mockImplementation(() => ready)
  live.remove.mock.mockImplementationOnce(async () => { throw new Error('temporary detach failure') })
  await tick()
  assert.equal(online.mock.callCount(), 2)
  assert.equal(network['runtime'], active)
  assert.notEqual(active.endpoint, old)
  assert.equal(network.state().relayState, 'online')
  assert.equal(network.target()?.endpointId, before.endpointId)
  assert.equal(network.target()?.relayUrl, before.relayUrl)
  assert.notDeepEqual(network.target()?.addresses, before.addresses)
  const port = Number(network.target()?.addresses[0].split(':')[1])
  assert.deepEqual(JSON.parse(await readFile(live.file, 'utf8')), { ...JSON.parse(live.saved), port })
  assert.equal(live.reads.mock.callCount(), 0)
  assert.equal(live.invalidated(), 0)
  assert.equal(live.remove.mock.callCount(), 1)
  assert.equal(old.isClosed(), false)
  assert.equal(await notice(), 'shadow/refresh-target/1')
  await tick(35_000)
  await tick()
  assert.equal(live.remove.mock.callCount(), 2)
  assert.equal(conn.closeReason(), null)
  if (duplicate) {
    // The retired endpoint can have no home yet still win a new registration.
    status.mock.mockImplementation(() => [])
    const stats = old.stats()
    assert.equal(stats['socket:relay_conns_success'].value, 0)
    assert.equal(stats['socket:relay_conns_closed'].value, 0)
    t.mock.method(old, 'stats', () => stats)
    stats['socket:relay_conns_success'].value = stats['socket:relay_conns_closed'].value = 1
    await tick()
    assert.equal(old.isClosed(), false, 'historical registration is not a conflict')
    stats['socket:relay_conns_success'].value++
    await tick()
    assert.equal(old.isClosed(), true)
    await conn.closed()
  } else conn.close(0n, Buffer.alloc(0))
  while (!old.isClosed()) await delay(10, undefined, { signal: t.signal })
  await network['operation']
  assert.equal(network.enabled, true, 'retired accept loop cannot take down the replacement')
  const reconnected = await child.connect(active.endpoint.addr(), DATA_ALPN)
  assert.match(Buffer.from(await (await reconnected.acceptUni()).readToEnd(128)).toString(), /^shadow\/listener\/1:/)
  reconnected.close(0n, Buffer.alloc(0))
  const output = logs.mock.calls.map(c => c.arguments.join(' ')).join('\n')
  assert.match(output, /"failure":"dns"/)
  assert.doesNotMatch(output, /private-|relay\.invalid|https:|synthetic/)
})

test('owner disable cancels a stalled native admission and no late candidate can publish', { timeout: 10_000 }, async t => {
  await using live = await restoredRelay(t)
  const { network, active, status, url, tick } = live
  const { Endpoint } = await import('@number0/iroh')
  const old = active.endpoint
  const entered = Promise.withResolvers<InstanceType<typeof Endpoint>>()
  t.mock.method(Endpoint.prototype, 'online', function (this: InstanceType<typeof Endpoint>) {
    entered.resolve(this)
    return new Promise<void>(() => {})
  })
  status.mock.mockImplementation(() => [{ url, isConnected: false }])
  await tick()
  const retry = tick(60_000)
  const candidate = await entered.promise
  assert.equal(network['runtime']?.endpoint, old)
  const response = await live.put({ enabled: false })
  await retry
  assert.equal(response.status, 200)
  assert.equal(candidate.isClosed(), true)
  assert.equal(old.isClosed(), true)
  assert.equal(network.state().state, 'disabled')
  assert.equal(JSON.parse(await readFile(live.file, 'utf8')).port, JSON.parse(live.saved).port)
})

test('disabling while the replacement port is being saved rolls back the hint before publication', { timeout: 10_000 }, async t => {
  await using live = await restoredRelay(t)
  const { network, active, status, url, tick } = live
  const { Endpoint } = await import('@number0/iroh')
  const old = active.endpoint
  status.mock.mockImplementation(() => [{ url, isConnected: false }])
  t.mock.method(Endpoint.prototype, 'online', async () => {})
  t.mock.method(Endpoint.prototype, 'homeRelayStatus', () => [{ url, isConnected: true }])
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const save = network['save'].bind(network)
  t.mock.method(network, 'save' as never, async (settings: Parameters<typeof save>[0]) => {
    await save(settings)
    entered.resolve()
    await release.promise
  }, { times: 1 })
  await tick()
  const retry = tick(60_000)
  await entered.promise
  const cancelled = once(network['recovering']!.signal, 'abort', { signal: t.signal })
  const disabling = live.put({ enabled: false })
  try { await cancelled } finally { release.resolve() }
  await retry
  assert.equal((await disabling).status, 200)
  assert.equal(active.endpoint, old)
  assert.equal(JSON.parse(await readFile(live.file, 'utf8')).port, JSON.parse(live.saved).port)
})

test('native DNS notification accelerates verified recovery even between samples, without leaking or reusing a stale watcher', async t => {
  const { Endpoint } = await import('@number0/iroh')
  const stop = t.mock.fn(async () => {})
  const events: Array<(...args: unknown[]) => void> = []
  t.mock.method(Endpoint.prototype, 'watchHomeRelay', (receive: (...args: unknown[]) => void) => {
    events.push(receive)
    return { stop }
  })
  await using live = await restoredRelay(t)
  const { active, network, url, status, probe, logs } = live
  const before = network.target()!
  const old = active.endpoint
  const ready = [{ url, isConnected: true }]
  status.mock.mockImplementation(() => ready)
  await live.tick()
  status.mock.mockImplementation(() => [{ url, isConnected: false }])
  const online = t.mock.method(Endpoint.prototype, 'online', async () => {})
  t.mock.method(Endpoint.prototype, 'homeRelayStatus', () => ready)
  const failure = { url, isConnected: false, lastError: 'private DNS lookup details' }
  probe.online()
  events[0]([{ ...failure, url: 'https://other.invalid/' }])
  events[0](null, [{ ...failure, authDeniedReason: 'private' }])
  events[0](null, [{ ...failure, isProtocolIncompatible: true }])
  await network['operation']
  assert.equal(probe.connect.mock.callCount(), 0)
  events[0](null, [failure])
  events[0]([failure])
  await network['operation']
  assert.equal(probe.connect.mock.callCount(), 1)
  assert.equal(probe.destroy.mock.callCount(), 1)
  assert.equal(online.mock.callCount(), 1)
  assert.equal(stop.mock.callCount(), 1)
  assert.equal(events.length, 2)
  assert.equal(old.isClosed(), true)
  assert.equal(network.state().relayState, 'online')
  assert.equal(network.target()?.endpointId, before.endpointId)
  assert.equal(live.invalidated(), 0)
  events[0](null, [failure])
  assert.equal(active.dnsFaultUntil, undefined)
  const output = logs.mock.calls.map(c => c.arguments.join(' ')).join('\n')
  assert.match(output, /"phase":"relay-dns","result":"verified"/)
  assert.doesNotMatch(output, /private|relay\.invalid|https:/)
  await network.shutdown()
  assert.equal(stop.mock.callCount(), 2)
})

test('OS lookup failure does not churn endpoints; network recovery and failed native admission respect separate backoffs', async t => {
  await using live = await restoredRelay(t)
  const { Endpoint } = await import('@number0/iroh')
  const { active, url, status, probe, tick } = live
  const old = active.endpoint
  status.mock.mockImplementation(() => [{ url, isConnected: false, lastError: 'DNS resolution failed' }])
  const online = t.mock.method(Endpoint.prototype, 'online', async () => {})
  const candidate = t.mock.method(Endpoint.prototype, 'homeRelayStatus', () => [{ url, isConnected: false }])
  await tick()
  probe.online()
  await tick(10_000)
  assert.equal(probe.connect.mock.callCount(), 1)
  assert.equal(online.mock.callCount(), 0)
  await tick()
  assert.equal(probe.connect.mock.callCount(), 2)
  assert.equal(online.mock.callCount(), 1)
  assert.equal(active.endpoint, old)
  candidate.mock.mockImplementation(() => [{ url, isConnected: true }])
  await tick(25_000)
  assert.equal(online.mock.callCount(), 1)
  await tick()
  assert.equal(online.mock.callCount(), 2)
  assert.equal(probe.connect.mock.callCount(), 2)
  assert.equal(old.isClosed(), true)
})

for (const scenario of ['recovered', 'disable'] as const) test(`in-flight DNS probe yields to ${scenario}`, { timeout: 5000 }, async t => {
  await using live = await restoredRelay(t)
  const { Endpoint } = await import('@number0/iroh')
  const { active, url, status, probe, tick } = live
  const old = active.endpoint
  const online = t.mock.method(Endpoint.prototype, 'online', async () => {})
  status.mock.mockImplementation(() => [{ url, isConnected: false, lastError: 'DNS error' }])
  probe.hold()
  const pending = tick()
  const socket = await probe.started
  if (scenario === 'disable') assert.equal((await live.put({ enabled: false })).status, 200)
  else {
    status.mock.mockImplementation(() => [{ url, isConnected: true }])
    socket.emit('secureConnect')
  }
  await pending
  assert.equal(probe.destroy.mock.callCount(), 1)
  assert.equal(online.mock.callCount(), 0)
  assert.equal(active.endpoint, old)
  assert.equal(old.isClosed(), scenario === 'disable')
})

test('a superseded or stale DNS hint never accelerates a different failure', async t => {
  await using live = await restoredRelay(t)
  const { status, url, probe, tick } = live
  const failure = (lastError?: string) => status.mock.mockImplementation(() => [{ url, isConnected: false, lastError }])
  failure('DNS lookup failed')
  await tick()
  failure('TLS certificate error')
  await tick(15_000)
  assert.equal(probe.connect.mock.callCount(), 1)
  failure('DNS lookup failed')
  await tick()
  assert.equal(probe.connect.mock.callCount(), 2)
  failure()
  await tick(25_000)
  assert.equal(probe.connect.mock.callCount(), 2)
})
