import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { devicePublicKeyFingerprint, encodeBase64Url } from './device-challenge.ts'
import { createMainCluster } from './main-cluster.ts'
import { InMemoryRegistrySnapshotAdapter } from './persistence.ts'
import type { PinPairingOfferV1 } from './pin-pairing.ts'

const key = new Uint8Array(32).fill(7)
const identity = { deviceId: 'device', nodeId: 'node', credentialId: 'credential' }
const path = '/nodes/v1/pending'

async function setup(adapter = new InMemoryRegistrySnapshotAdapter()) {
  const cluster = await createMainCluster({
    snapshotAdapter: adapter,
    authorizeOfferCreation: req => req.headers.has('x-owner'),
    clientKey: () => 'test',
    localHello: { protocolMajor: 1, protocolMinor: 0, implementationVersion: 'test', features: [] },
  })
  const app = new Hono()
  for (const plugin of cluster.plugins) plugin(app)
  const fingerprint = await devicePublicKeyFingerprint(key)
  const post = (url: string, body: unknown, owner = true) => app.request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(owner ? { 'x-owner': 'yes' } : {}) },
    body: JSON.stringify(body),
  })
  return {
    cluster, adapter,
    offer: async () => (await post('/pair/v1/offers', {})).json() as Promise<PinPairingOfferV1>,
    present: (offer: PinPairingOfferV1, extra = {}) => post('/pair/v1/present', {
      version: 1, offerId: offer.offerId, pin: offer.pin, ...identity,
      deviceIdentityFingerprint: fingerprint, devicePublicKey: encodeBase64Url(key),
      pendingId: 'id', displayName: 'child', ...extra,
    }, false),
    list: async () => (await app.request(path, { headers: { 'x-owner': 'yes' } })).json(),
    approve: (extra = {}) => post(`${path}/id/approve`, {
      version: 1, expectedDeviceIdentityFingerprint: fingerprint, ...extra,
    }),
    reject: (owner = true, fp = fingerprint) => post(`${path}/id/reject`, { expectedDeviceIdentityFingerprint: fp }, owner),
  }
}

test('device requests use only device fields and survive restart', async () => {
  const s = await setup()
  const offer = await s.offer()
  assert.deepEqual(Object.keys(offer).sort(), ['expiresAt', 'offerId', 'pin', 'version'])
  const legacy = { member: { kind: 'new', user: 'alex' } }
  assert.equal((await s.present(offer, legacy)).status, 400)
  assert.equal((await s.present(offer)).status, 202)
  const restored = await setup(s.adapter)
  assert.deepEqual(Object.keys(await restored.list()).sort(), ['pending', 'version'])
  assert.equal((await restored.approve(legacy)).status, 400)
  assert.equal((await restored.approve()).status, 200)
  assert.equal((await setup(s.adapter)).cluster.registry.authenticate(identity).state, 'approved')
})

test('pending rejection requires authorization and fingerprint and persists across restart', async () => {
  const s = await setup()
  assert.equal((await s.present(await s.offer())).status, 202)
  assert.equal((await s.reject(false)).status, 401)
  assert.equal((await s.reject(true, 'wrong')).ok, false)
  assert.equal((await s.reject()).status, 200)
  assert.deepEqual((await setup(s.adapter)).cluster.registry.getPending(), [])
})

test('failed snapshot cannot activate credentials or leak an approval into a queued save', async () => {
  const s = await setup()
  assert.equal((await s.present(await s.offer())).status, 202)
  const save = s.adapter.save.bind(s.adapter)
  const blocked = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  s.adapter.save = snapshot => {
    s.adapter.save = save
    started.resolve()
    return blocked.promise
  }
  const response = s.approve()
  await started.promise
  assert.throws(() => s.cluster.registry.authenticate(identity))
  const queued = s.cluster.save()
  blocked.reject(new Error('storage unavailable'))
  assert.equal((await response).ok, false)
  await queued
  assert.throws(() => s.cluster.authority.issue(identity, 'test'))
  assert.throws(() => s.cluster.registry.authenticate(identity))
  assert.deepEqual((await s.adapter.load())?.nodes, [])
})
