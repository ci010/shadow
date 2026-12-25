import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ConfigSchema } from '../../config/schema.ts'
import { FolderRegistry } from '../../folders/registry.ts'
import { startProjectHost } from './host.ts'
import { readFile, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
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
  return { network, put, app, close, invalidated: () => invalidated }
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
    ...['http://example.com', 'https://relay.iroh.network', 'https://user:pwd@relay.invalid', 'https://example.com/api']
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
