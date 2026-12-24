import assert from 'node:assert/strict'
import { join } from 'node:path'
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
