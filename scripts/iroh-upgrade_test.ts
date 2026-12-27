import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { AtomicDeviceCredentialReferenceStore } from '../src/cluster/device-credential-reference-store.ts'
import { ProtectedEd25519DeviceCredentialProvider } from '../src/cluster/device-credentials.ts'
import { DirectDeviceUi } from '../src/cluster/direct-device-ui.ts'
import { irohUpgradePlugin, matchesLegacyUpgrade, pairingScopeEndpoint } from '../src/cluster/iroh-upgrade.ts'
import { createMainCluster } from '../src/cluster/main-cluster.ts'
import { InMemoryRegistrySnapshotAdapter } from '../src/cluster/persistence.ts'
import { InMemoryPairingNodeRegistry } from '../src/cluster/registry.ts'
import { DATA_ALPN, localAddresses, openLoopbackEndpointForTest } from '../src/network/iroh/endpoint.ts'
import { serveApproved } from '../src/network/iroh/transport.ts'
import { deriveRuntimePaths } from '../src/runtime/runtime-cli.ts'
import { withTempWorkspace } from '../src/testing/workspace.ts'
import { runUpgrade } from './iroh-upgrade.ts'

test('HTTP upgrade: pinned Main, durable dual proof, DATA grant required before switch, explicit recovery', { timeout: 25_000 }, async t => {
  const main = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: true })
  t.after(() => main.close())
  const target = { kind: 'iroh' as const, endpointId: main.id().toString(), addresses: localAddresses(main) }
  const keys = new Map<string, Uint8Array>()
  const store = { providerId: 'test', async load(id: string) { return keys.get(id) ?? null },
    async save(id: string, value: Uint8Array) { keys.set(id, value) } }
  const identity = await new ProtectedEd25519DeviceCredentialProvider(store).loadOrCreateKey('key', new AbortController().signal)
  const auth = { deviceId: 'device', nodeId: 'child', credentialId: 'credential' }
  const adapter = new InMemoryRegistrySnapshotAdapter()
  const initial = new InMemoryPairingNodeRegistry().exportSnapshot(new Date())
  initial.nodes.push({ version: 1, state: 'approved', ...auth, displayName: 'test', approvedAt: new Date().toISOString(),
    devicePublicKey: identity.devicePublicKey, deviceIdentityFingerprint: identity.deviceIdentityFingerprint })
  await adapter.save(initial)
  const cluster = await createMainCluster({ snapshotAdapter: adapter, authorizeOfferCreation: () => false, clientKey: () => 'test',
    localHello: { protocolMajor: 1, protocolMinor: 0, implementationVersion: 'test', features: [] } })
  const ui = new DirectDeviceUi(cluster, () => true)
  t.after(() => ui.close())
  let allowGrant = false
  const app = new Hono()
  let bind: Request | undefined
  let tamper = 'X-Shadow-Iroh-Signature'
  app.use('/nodes/v1/iroh/upgrade/bind', async (c, next) => {
    bind = c.req.raw.clone()
    if (tamper) c.req.raw.headers.set(tamper, 'A'.repeat(86))
    await next()
  })
  ui.plugin()(app)
  irohUpgradePlugin({ viewer: req => ui.admittedNode(req), target: () => target, cluster: () => cluster })(app)
  app.get('/nodes/v1/iroh/target', c => allowGrant && ui.authorize(c.req.raw) ? c.json(target) : c.body(null, 403))
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const legacyEndpoint = `http://127.0.0.1:${addr.port}`
  const serveData = async () => {
    const next = await main.acceptNext()
    assert.ok(next)
    const conn = await (await next.accept()).connect()
    assert.deepEqual(Buffer.from(conn.alpn()), DATA_ALPN)
    assert.equal(conn.remoteId().toString(), cluster.registry.authenticate(auth).irohEndpointId)
    await serveApproved(conn, async () => {
      const socket = createConnection({ host: '127.0.0.1', port: addr.port, allowHalfOpen: true })
      socket.on('error', () => socket.destroy())
      await once(socket, 'connect')
      return socket
    })
  }
  await withTempWorkspace(async dataDir => {
    const path = join(dataDir, 'child.json')
    const paths = deriveRuntimePaths(path, dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
    const original = JSON.stringify({ version: 1, mode: 'child', dataDir, mainEndpoint: legacyEndpoint, localNodeId: auth.nodeId,
      workdirs: [{ workdirId: 'work', displayName: 'Work', rootPath: dataDir }] })
    await writeFile(path, original)
    const refs = new AtomicDeviceCredentialReferenceStore(paths.childCredentialPath)
    await refs.save({ version: 1, kind: 'protected-device-credential', ...auth, keyId: identity.keyId,
      providerId: identity.providerId, deviceIdentityFingerprint: identity.deviceIdentityFingerprint })
    const reference = await refs.load()
    const upgrade = (id = target.endpointId) => runUpgrade(['--config', path, '--main-id', id], store)
    await assert.rejects(runUpgrade(['--config', path], store), /trusted Main/)
    await assert.rejects(upgrade('aa'.repeat(32)), /mismatch/)
    assert.equal(keys.size, 1)
    await assert.rejects(upgrade(), /refused the upgrade proof/)
    assert.ok(bind)
    tamper = 'X-Shadow-Device-Signature'
    await assert.rejects(upgrade(), /refused the upgrade proof/)
    tamper = ''
    assert.equal((await fetch(legacyEndpoint + '/nodes/v1/iroh/upgrade/bind', { method: 'POST', headers: bind.headers })).status, 403, 'failed proof consumes challenge')
    const save = adapter.save.bind(adapter)
    adapter.save = async () => { throw new Error('disk full') }
    await assert.rejects(upgrade(), /refused the upgrade proof/)
    assert.equal(cluster.registry.authenticate(auth).irohEndpointId, undefined)
    adapter.save = save
    let changes = 0
    cluster.observeInventory(() => changes++)
    await Promise.all([serveData(), assert.rejects(upgrade(), /grant rejected/)])
    assert.equal(changes, 1)
    const bound = cluster.registry.authenticate(auth)
    assert.equal(bound.irohUpgrade, true)
    assert.deepEqual((await adapter.load())?.nodes[0], bound)
    assert.equal(await readFile(path, 'utf8'), original)
    await assert.rejects(readFile(join(dataDir, 'iroh-target.v1.json')), { code: 'ENOENT' })
    await assert.rejects(cluster.bindIrohEndpoint!(auth, 'aa'.repeat(32)))
    allowGrant = true
    await Promise.all([serveData(), upgrade()])
    const current = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(current.mainEndpoint, `iroh://${target.endpointId}`)
    assert.deepEqual(current.workdirs, JSON.parse(original).workdirs)
    assert.deepEqual(await refs.load(), reference)
    assert.equal(await pairingScopeEndpoint(dataDir, 'child', 'credential', current.mainEndpoint), legacyEndpoint)
    assert.equal(await pairingScopeEndpoint(dataDir, 'child', 'different', current.mainEndpoint), current.mainEndpoint)
    await runUpgrade(['--config', path, '--restore'], store)
    assert.equal(await readFile(path, 'utf8'), original)
    assert.ok(await matchesLegacyUpgrade(dataDir, 'child', 'credential', legacyEndpoint))
    assert.ok(!await matchesLegacyUpgrade(dataDir, 'child', 'other', legacyEndpoint))
    await cluster.revoke(auth.nodeId)
    await assert.rejects(cluster.bindIrohEndpoint!(auth, bound.irohEndpointId!))
    assert.equal((await adapter.load())?.nodes[0].irohUpgrade, true)
  })
})

test('upgrade refuses native Iroh and already claimed endpoints including tombstones', () => {
  const registry = new InMemoryPairingNodeRegistry()
  const now = new Date()
  const snapshot = registry.exportSnapshot(now)
  const native = { version: 1 as const, state: 'approved' as const, deviceId: 'd1', nodeId: 'n1', credentialId: 'c1', displayName: 'native',
    approvedAt: now.toISOString(), devicePublicKey: randomBytes(32).toString('base64url'), deviceIdentityFingerprint: 'a'.repeat(64),
    irohEndpointId: 'b'.repeat(64) }
  const legacy = { ...native, nodeId: 'n2', deviceId: 'd2', credentialId: 'c2', deviceIdentityFingerprint: 'c'.repeat(64),
    devicePublicKey: randomBytes(32).toString('base64url'), irohEndpointId: undefined }
  snapshot.nodes.push(native, legacy)
  registry.restoreSnapshot(snapshot, now)
  assert.throws(() => registry.bindIrohEndpoint(native, native.irohEndpointId), /already exists/)
  assert.throws(() => registry.bindIrohEndpoint(legacy, native.irohEndpointId), /already exists/)
  registry.revoke(native, 'test', now)
  assert.throws(() => registry.bindIrohEndpoint(legacy, native.irohEndpointId), /already exists/)
  assert.equal(registry.authenticate(legacy).irohUpgrade, undefined)
  registry.bindIrohEndpoint(legacy, 'f'.repeat(64))
  registry.revoke(legacy, 'test', now)
  registry.createOffer('encrypted', now, new Date(now.getTime() + 60_000))
  registry.presentOffer({ offerId: 'encrypted', pendingId: 'encrypted', deviceId: legacy.deviceId, nodeId: legacy.nodeId,
    devicePublicKey: legacy.devicePublicKey, credentialId: legacy.credentialId, displayName: legacy.displayName,
    deviceIdentityFingerprint: legacy.deviceIdentityFingerprint }, now, { endpointId: 'f'.repeat(64), ticketHash: 'd'.repeat(64) })
  assert.equal(registry.approve({ pendingId: 'encrypted', credentialId: legacy.credentialId,
    expectedDeviceIdentityFingerprint: legacy.deviceIdentityFingerprint }, now).irohUpgrade, true)
  registry.revoke(legacy, 'test', now)
  const request = (node: typeof legacy, id: string) => {
    registry.createOffer(id, now, new Date(now.getTime() + 60_000))
    const { deviceId, nodeId, credentialId, deviceIdentityFingerprint, devicePublicKey, displayName } = node
    registry.presentOffer({ offerId: id, pendingId: id, deviceId, nodeId, credentialId, deviceIdentityFingerprint, devicePublicKey, displayName }, now)
  }
  assert.throws(() => request({ ...native, irohEndpointId: undefined }, 'native'), /already exists/)
  request(legacy, 'restored')
  const restarted = new InMemoryPairingNodeRegistry()
  restarted.restoreSnapshot(registry.exportSnapshot(now), now)
  assert.throws(() => restarted.authenticate(legacy), /revoked/)
  const approved = restarted.approve({ pendingId: 'restored', credentialId: legacy.credentialId,
    expectedDeviceIdentityFingerprint: legacy.deviceIdentityFingerprint }, now)
  assert.equal(approved.irohEndpointId, undefined, 're-approving HTTP does not automatically reauthorize Iroh')
})
