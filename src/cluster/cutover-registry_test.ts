import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ApprovedNodeV1, RegistrySnapshotV2, RevokedNodeV1 } from './contracts.ts'
import { cutoverRegistry } from './cutover-registry.ts'
import { AtomicFileRegistrySnapshotAdapter, RegistrySnapshotCoordinator } from './persistence.ts'
import { InMemoryPairingNodeRegistry } from './registry.ts'

const now = new Date('2026-01-01T00:00:00Z')
const later = new Date(now.getTime() + 1000)
const peer = 'a'.repeat(64)
const old: ApprovedNodeV1 = {
  version: 1, state: 'approved', approvedAt: now.toISOString(), deviceId: 'device', nodeId: 'node',
  credentialId: 'cred', devicePublicKey: 'A'.repeat(43), deviceIdentityFingerprint: 'fp', displayName: 'Old',
}
const revoked: RevokedNodeV1 = { ...old, state: 'revoked', revokedAt: later.toISOString(), reason: 'removed' }
const bind = (node: ApprovedNodeV1 | RevokedNodeV1) => node.approvedAt === old.approvedAt ? peer : undefined
const empty = new InMemoryPairingNodeRegistry().exportSnapshot(now)

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(process.cwd(), '.cutover-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'registry.v1.json')
  const side = join(dir, 'iroh-registry.v1.json')
  const put = (value: unknown) => writeFile(path, JSON.stringify(value))
  const get = async (file = path): Promise<RegistrySnapshotV2> => JSON.parse(await readFile(file, 'utf8'))
  async function start() {
    const registry = new InMemoryPairingNodeRegistry()
    const coordinator = new RegistrySnapshotCoordinator(registry, cutoverRegistry(path, bind))
    await coordinator.restore(now)
    return { registry, save: () => coordinator.save(later) }
  }
  return { path, side, put, get, start }
}

function request(registry: InMemoryPairingNodeRegistry, id = old, endpointId = peer) {
  registry.createOffer('offer', now, later)
  const { deviceId, nodeId, displayName, devicePublicKey, deviceIdentityFingerprint, credentialId } = id
  registry.presentOffer({ deviceId, nodeId, displayName, devicePublicKey, deviceIdentityFingerprint,
    credentialId, offerId: 'offer', pendingId: 'pending' }, now, { endpointId, ticketHash: 'f'.repeat(64) })
  return () => registry.approve({ pendingId: 'pending', credentialId,
    expectedDeviceIdentityFingerprint: deviceIdentityFingerprint }, later)
}

test('v1 projection and C revocation leave only rollback-compatible state in A', async t => {
  const { put, start, get, side } = await fixture(t)
  const { workdirs, nodeSupport, ...base } = empty
  const v1 = { ...base, version: 1, capabilities: [], nodes: [old] }
  await put(v1)
  const { registry, save } = await start()
  assert.deepEqual(registry.listNodes(), [{ ...old, irohEndpointId: peer, irohUpgrade: true }])
  await save()
  assert.deepEqual(await get(), v1)
  registry.revoke(old, revoked.reason, later)
  await save()
  assert.deepEqual((await get()).nodes, [revoked])
  await assert.rejects(get(side), { code: 'ENOENT' })
  assert.deepEqual((await start()).registry.getApprovedNodes(), [])
})

test('A revocation and later approval are authoritative; stale C save fails', async t => {
  const { put, start, get } = await fixture(t)
  await put({ ...empty, nodes: [old] })
  const stale = await start()
  await put({ ...empty, nodes: [revoked] })
  await assert.rejects(stale.save(), /Conflicting/)
  assert.deepEqual((await start()).registry.listNodes(), [{ ...revoked, irohEndpointId: peer, irohUpgrade: true }])
  const fresh = { ...old, approvedAt: later.toISOString() }
  await put({ ...empty, nodes: [fresh] })
  assert.deepEqual((await start()).registry.listNodes(), [fresh])
  assert.deepEqual((await get()).nodes, [fresh])
})

test('Iroh-only pending, approval, support and revocation never enter A', async t => {
  const { path, get, start, side } = await fixture(t)
  const { registry, save } = await start()
  const approve = request(registry)
  await save()
  assert.deepEqual((await start()).registry.getPending(), registry.getPending())
  const approved = approve()
  registry.advertiseNodeSupport(approved, approved.nodeId, { operations: [] })
  await save()
  assert.deepEqual((await start()).registry.listNodes(), [approved])
  assert.equal((await get(side)).nodeSupport.length, 1)
  registry.revoke(approved, 'removed', later)
  await save()
  assert.deepEqual((await start()).registry.getApprovedNodes(), [])
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('Iroh reapproval is pinned to a verified A tombstone, never a new HTTP grant', async t => {
  const { path, put, start, get } = await fixture(t)
  await put({ ...empty, nodes: [revoked] })
  const { registry, save } = await start()
  const approve = request(registry)
  await save()
  assert.equal((await start()).registry.getPending().length, 1)
  const approved = approve()
  await save()
  assert.deepEqual((await start()).registry.getApprovedNodes(), [approved])
  assert.deepEqual((await get()).nodes, [revoked])
  await assert.rejects(cutoverRegistry(path, () => undefined).load(), /Conflicting/)
  await put({ ...empty, nodes: [{ ...old, approvedAt: later.toISOString() }] })
  await assert.rejects(start(), /Conflicting/)
  await put({ ...empty, nodes: [{ ...revoked, revokedAt: now.toISOString() }] })
  await assert.rejects(start(), /Conflicting/)
  await rm(path)
  await assert.rejects(start(), /Conflicting/)
})

test('A revocation precedes C changes; failed C write propagates and is retryable', async t => {
  const { put, start, get, side } = await fixture(t)
  await put({ ...empty, nodes: [old] })
  const { registry, save } = await start()
  registry.revoke(old, revoked.reason, later)
  request(registry, { ...old, credentialId: 'cred2', deviceId: 'device2', nodeId: 'node2',
    devicePublicKey: 'B'.repeat(43), deviceIdentityFingerprint: 'fp2' }, 'b'.repeat(64))
  const prototype = AtomicFileRegistrySnapshotAdapter.prototype
  const failFirst = t.mock.method(prototype, 'save', async () => { throw new Error('first write failed') })
  await assert.rejects(save(), /first write failed/)
  assert.equal(failFirst.mock.callCount(), 1)
  assert.deepEqual((await get()).nodes, [old])
  await assert.rejects(get(side), { code: 'ENOENT' })
  failFirst.mock.restore()
  const original = prototype.save
  const mock = t.mock.method(prototype, 'save', async function(this: AtomicFileRegistrySnapshotAdapter, data: RegistrySnapshotV2) {
    if (this.filePath === side) throw new Error('disk full')
    await original.call(this, data)
  })
  await assert.rejects(save(), /disk full/)
  assert.deepEqual((await get()).nodes, [revoked])
  assert.deepEqual((await start()).registry.getApprovedNodes(), [])
  mock.mock.restore()
  await save()
  assert.deepEqual((await get(side)).nodes, [])
  assert.equal((await start()).registry.getPending().length, 1)
})

test('reject malformed files, legacy Iroh fields, conflicts and IO errors', async t => {
  const { put, start, side } = await fixture(t)
  await put(null)
  await assert.rejects(start())
  await put({ ...empty, nodes: [{ ...old, irohEndpointId: peer }] })
  await assert.rejects(start(), /Conflicting/)
  await put({ ...empty, nodes: [old] })
  await writeFile(side, JSON.stringify({ ...empty, nodes: [{ ...old, irohEndpointId: peer }] }))
  await assert.rejects(start(), /Conflicting/)
  await writeFile(side, '{')
  await assert.rejects(start(), SyntaxError)
  await rm(side)
  await mkdir(side)
  await assert.rejects(start(), { code: 'EISDIR' })
})
