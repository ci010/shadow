import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { validateRegistrySnapshot } from './contracts.ts'
import { devicePublicKeyFingerprint, encodeBase64Url } from './device-challenge.ts'
import { createMainCluster, type MainClusterOptions } from './main-cluster.ts'
import { InMemoryRegistrySnapshotAdapter } from './persistence.ts'
import type { PinPairingOfferV1 } from './pin-pairing.ts'

const key = new Uint8Array(32).fill(7)
const identity = { deviceId: 'device', nodeId: 'node', credentialId: 'credential' }
const member = { kind: 'new', user: 'alex' } as const
const existing = { kind: 'existing', user: 'alex' } as const
const source = 'private-source'
const path = '/nodes/v1/pending'
const hooks: NonNullable<MainClusterOptions['members']> = {
  approve: (_, commit) => commit(),
  live: offer => offer.kind === 'existing' && offer.source === source,
  list: () => ({ other: 'sam' }),
}

async function setup(adapter = new InMemoryRegistrySnapshotAdapter(), members: typeof hooks | null = hooks) {
  const cluster = await createMainCluster({
    members: members ?? undefined,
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
    present: (offer: PinPairingOfferV1, intent?: unknown, extra = {}) => post('/pair/v1/present', {
      version: 1, offerId: offer.offerId, pin: offer.pin, member: intent, ...identity,
      deviceIdentityFingerprint: fingerprint, devicePublicKey: encodeBase64Url(key),
      pendingId: 'id', displayName: 'child', ...extra,
    }, false),
    list: async () => (await app.request(path, { headers: { 'x-owner': 'yes' } })).json(),
    approve: (intent?: unknown) => post(`${path}/id/approve`, {
      version: 1, expectedDeviceIdentityFingerprint: fingerprint, member: intent,
    }),
    reject: (owner = true, fp = fingerprint) => post(`${path}/id/reject`, { expectedDeviceIdentityFingerprint: fp }, owner),
  }
}

test('team invitations require a strict intent and approval echo, including across restart', async () => {
  const s = await setup()
  const offer = await s.offer()
  assert.deepEqual(offer.member, { kind: 'new' })
  for (const bad of [undefined, existing, { ...member, source }, { ...member, user: 'Bad' }, { ...member, user: 'a'.repeat(33) }]) {
    assert.equal((await s.present(offer, bad)).ok, false)
  }
  assert.equal((await s.present(offer, member, { memberSource: source })).status, 400)
  assert.equal((await s.present(offer, member)).status, 202)
  const restored = await setup(s.adapter)
  const list = await restored.list()
  assert.equal(list.team, true)
  assert.deepEqual(list.members, hooks.list())
  assert.deepEqual(list.pending[0].member, member)
  for (const bad of [undefined, existing, { ...member, user: 'bob' }, { ...member, source }]) {
    assert.equal((await restored.approve(bad)).ok, false)
  }
  assert.equal((await restored.approve(member)).status, 200)
  assert.equal((await setup(s.adapter)).cluster.registry.authenticate(identity).state, 'approved')
})

test('Child invitations keep the source private and reject forged, stale or incomplete attribution', async () => {
  let live = true
  const sponsor = { kind: 'new', source: 'child:synthetic', invitedBy: 'sam' } as const
  const s = await setup(undefined, { ...hooks, live: offer => live && offer.source === sponsor.source })
  const offer = await s.cluster.createMemberOffer!(sponsor)
  assert.deepEqual(offer.member, { kind: 'new' })
  assert.equal(JSON.stringify(offer).includes(sponsor.source), false)
  assert.equal('invitedBy' in offer, false)
  assert.equal((await s.present(offer, member, { invitedBy: 'alice' })).status, 400)
  assert.equal((await s.present(offer, existing)).ok, false)
  live = false
  assert.equal((await s.present(offer, member)).ok, false)
  live = true
  assert.equal((await s.present(offer, member)).status, 202)
  assert.equal((await s.present(await s.offer(), member)).ok, false)
  const snapshot = (await s.adapter.load())!
  assert.equal(snapshot.pending[0].memberSource, sponsor.source)
  assert.equal(snapshot.pending[0].invitedBy, sponsor.invitedBy)
  for (const bad of [{ memberSource: undefined }, { invitedBy: undefined }, { invitedBy: 'BAD' },
    { memberSource: 'main' }, { member: existing }, { member: undefined }]) {
    assert.equal(validateRegistrySnapshot({ ...snapshot, pending: [{ ...snapshot.pending[0], ...bad }] }).success, false)
  }
})

test('existing-user source is private, persists, and must remain live at presentation and approval', async () => {
  let live = true
  const members = { ...hooks, live: (offer: Parameters<typeof hooks.live>[0]) => live && hooks.live(offer) }
  const s = await setup(undefined, members)
  const offer = await s.cluster.createMemberOffer!({ ...existing, source })
  assert.deepEqual(offer.member, existing)
  assert.equal(JSON.stringify(offer).includes(source), false)
  assert.equal((await s.present(offer, member)).ok, false)
  assert.equal((await s.present(offer, { ...existing, user: 'bob' })).ok, false)
  live = false
  assert.equal((await s.present(offer, existing)).ok, false)
  live = true
  assert.equal((await s.present(offer, existing)).status, 202)
  // Retrying the same device with a different invitation must not silently keep the original binding.
  assert.equal((await s.present(await s.offer(), member)).ok, false)
  const snapshot = (await s.adapter.load())!
  assert.equal(snapshot.pending[0].memberSource, source)
  for (const bad of [{ memberSource: undefined }, { member }, { member: { ...existing, extra: true } }]) {
    assert.equal(validateRegistrySnapshot({ ...snapshot, pending: [{ ...snapshot.pending[0], ...bad }] }).success, false)
  }
  const restored = await setup(s.adapter, members)
  assert.equal(JSON.stringify(await restored.list()).includes(source), false)
  live = false
  assert.equal((await restored.approve(existing)).ok, false)
  live = true
  assert.equal((await restored.approve(existing)).status, 200)
})

test('legacy pending cannot be approved in team mode; rejection requires owner and fingerprint', async () => {
  const legacy = await setup(undefined, null)
  const offer = await legacy.offer()
  assert.equal((await legacy.present(offer, member)).ok, false)
  assert.equal((await legacy.present(offer)).status, 202)
  const s = await setup(legacy.adapter)
  assert.equal((await s.approve()).ok, false)
  assert.equal((await s.reject(false)).status, 401)
  assert.equal((await s.reject(true, 'wrong')).ok, false)
  assert.equal((await s.reject()).status, 200)
  assert.deepEqual((await setup(s.adapter)).cluster.registry.getPending(), [])
})

test('failed member transaction or snapshot cannot activate credentials or leak an approval into a queued save', async () => {
  const s = await setup()
  assert.equal((await s.present(await s.offer(), member)).status, 202)
  for (const approve of [() => {}, (_: unknown, commit: () => void) => { commit(); throw new Error('rollback') }]) {
    const restored = await setup(s.adapter, { ...hooks, approve })
    assert.equal((await restored.approve(member)).ok, false)
    assert.throws(() => restored.cluster.registry.authenticate(identity))
  }
  const save = s.adapter.save.bind(s.adapter)
  const blocked = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  s.adapter.save = snapshot => {
    s.adapter.save = save
    started.resolve()
    return blocked.promise
  }
  const response = s.approve(member)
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
