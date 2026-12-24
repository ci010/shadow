import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { Hono } from 'hono'
import { registerGatewayRoutes } from '../gateway/server.ts'
import { ProtectedEd25519DeviceCredentialProvider } from './device-credentials.ts'
import { createMainCluster, MAIN_CLUSTER_LAUNCH_CREDENTIAL_EXEMPTIONS, type MainClusterOptions } from './main-cluster.ts'
import { InMemoryRegistrySnapshotAdapter } from './persistence.ts'
import { presentPinPairing } from './pin-pairing-client.ts'
import type { PinPairingOfferV1 } from './pin-pairing.ts'

const endpointId = 'ab'.repeat(32)
const other = 'bc'.repeat(32)
const admin = { Authorization: 'Bearer test', 'Content-Type': 'application/json' }
const offerPath = '/pair/v2/offers'
const post = { method: 'POST', headers: admin }

function fixture() {
  const adapter = new InMemoryRegistrySnapshotAdapter()
  const peers = new WeakMap<Request, string>()
  const rejected: string[] = []
  const issued: { offer: PinPairingOfferV1; ticket: string }[] = []
  const bridge: NonNullable<MainClusterOptions['irohPairing']> = {
    async issue(offer, signal, ticket) {
      signal.throwIfAborted()
      issued.push({ offer, ticket })
      return 'opaque'
    },
    peer: request => peers.get(request),
    rejected: hash => { rejected.push(hash) },
  }
  async function start(enabled = true) {
    const cluster = await createMainCluster({
      snapshotAdapter: adapter,
      localHello: { protocolMajor: 1, protocolMinor: 0, implementationVersion: 'test', features: [] },
      authorizeOfferCreation: request => request.headers.get('Authorization') === admin.Authorization,
      clientKey: () => 'test',
      irohPairing: enabled ? bridge : undefined,
    })
    const app = new Hono()
    registerGatewayRoutes(app, [...cluster.plugins], {
      launchCredential: 'test', launchCredentialExemptions: MAIN_CLUSTER_LAUNCH_CREDENTIAL_EXEMPTIONS,
    })
    async function issue() {
      const response = await app.request(offerPath, post)
      assert.equal(response.status, 201)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
      assert.deepEqual(await response.json(), { invitation: 'opaque' })
      return issued.at(-1)!
    }
    async function present(request: Request, id?: string) {
      if (id !== undefined) peers.set(request, id)
      return await app.fetch(request)
    }
    return { app, cluster, issue, present }
  }
  return { start, issued, rejected, bridge, adapter }
}

function child(suffix = '') {
  const keys = new Map<string, Uint8Array>()
  const credentialProvider = new ProtectedEd25519DeviceCredentialProvider({
    providerId: 'test',
    load: async id => keys.get(id)?.slice() ?? null,
    save: async (id, value) => { keys.set(id, value.slice()) },
  })
  return (offer: PinPairingOfferV1, send: (request: Request) => Promise<Response>, id = endpointId) => {
    const ids = ['device', 'pending', 'credential'].map(id => id + suffix)
    return presentPinPairing({
      endpoint: 'https://main.test', localNodeId: `node${suffix}`, displayName: 'Child', credentialProvider,
      referenceStore: { load: async () => null, save: async () => {} },
      idFactory: () => ids.shift()!, offerId: offer.offerId, pin: offer.pin, irohEndpointId: id,
      fetchPairing: (url, init) => send(new Request(url, init)),
    })
  }
}

test('Iroh issuance is opt-in, authorized and fails closed without exposing transport errors', async () => {
  const { start, bridge, issued } = fixture()
  assert.equal((await (await start(false)).app.request(offerPath, post)).status, 404)
  const { app, cluster } = await start()
  assert.equal((await app.request(offerPath, { method: 'POST' })).status, 401)
  assert.equal(issued.length, 0)
  bridge.issue = async (_, __, ticket) => { throw new Error(`sensitive: ${ticket}`) }
  const failed = await app.request(offerPath, post)
  assert.equal(failed.status, 503)
  assert.equal(failed.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await failed.json(), { error: 'invitation_unavailable' })
  assert.deepEqual(cluster.registry.exportSnapshot(new Date()).offers, [])
})

test('only an attested transport and matching Shadow key signature can consume an Iroh offer', async () => {
  const { start, adapter } = fixture()
  const { app, issue, present, cluster } = await start()
  const pair = child()
  const http = await (await app.request('/pair/v1/offers', post)).json()
  await assert.rejects(pair(http, request => present(request, endpointId)), /404/)
  const { offer, ticket } = await issue()
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/)
  const ticketHash = createHash('sha256').update(ticket).digest('hex')
  await pair(offer, async request => {
    const signature = 'X-Shadow-Iroh-Binding'
    assert.match(request.headers.get(signature)!, /^[A-Za-z0-9_-]{86}$/)
    const spoofed = request.clone()
    spoofed.headers.set('X-Shadow-Iroh-Endpoint', endpointId)
    assert.equal((await present(spoofed)).status, 404)
    const unsigned = request.clone()
    unsigned.headers.delete(signature)
    assert.equal((await present(unsigned, endpointId)).status, 401)
    assert.equal((await present(request.clone(), other)).status, 401)
    const body = await request.clone().json()
    const changed = new Request(request.clone(), { body: JSON.stringify({ ...body, nodeId: 'changed' }) })
    assert.equal((await present(changed, endpointId)).status, 401)
    return present(request, endpointId)
  })
  const recovered = await start()
  await pair(offer, req => recovered.present(req, endpointId))
  assert.equal(recovered.cluster.registry.getPending().length, 1)
  await assert.rejects(pair(offer, req => recovered.present(req, other), other), /404/)
  const snapshot = (await adapter.load())!
  assert.equal(JSON.stringify(snapshot).includes(ticket), false)
  assert.deepEqual(snapshot.pending[0].iroh, { endpointId, ticketHash })
  const retry = await issue()
  await assert.rejects(pair(retry.offer, req => present(req, other), other), /409/)
  await assert.rejects(child('-second')(retry.offer, req => present(req, endpointId)), /409/)
  assert.deepEqual(cluster.registry.getPending(), snapshot.pending)
  const restarted = (await start()).cluster
  const changes: string[] = []
  restarted.observeInventory(() => changes.push(restarted.registry.getNodeState('node')))
  await restarted.approve({ pendingId: 'pending', credentialId: 'credential',
    expectedDeviceIdentityFingerprint: snapshot.pending[0].deviceIdentityFingerprint })
  assert.equal(restarted.registry.getApprovedNodes()[0].irohEndpointId, endpointId)
  assert.equal(JSON.stringify(await adapter.load()).includes(ticketHash), false)
  await restarted.revoke('node')
  assert.deepEqual(changes, ['approved', 'revoked'])
  assert.equal((await start()).cluster.registry.listNodes()[0].irohEndpointId, endpointId)
})

test('snapshot restore enforces unique bindings; durable rejection cancels only the original ticket', async () => {
  const { start, rejected, adapter } = fixture()
  const { issue, present } = await start()
  const { offer, ticket } = await issue()
  const { reference } = await child()(offer, request => present(request, endpointId))
  const { app, cluster } = await start()
  const snapshot = (await adapter.load())!
  const pending = snapshot.pending[0]
  const restore = () => cluster.registry.restoreSnapshot(snapshot, new Date())
  pending.iroh!.endpointId = endpointId.toUpperCase()
  assert.throws(restore, /Iroh/)
  pending.iroh!.endpointId = endpointId
  snapshot.pending.push({ ...pending, pendingId: 'different', nodeId: 'other', deviceId: 'second',
    iroh: { endpointId, ticketHash: other } })
  assert.throws(restore, /duplicate/)
  const reject = (expectedDeviceIdentityFingerprint: string) => app.request('/nodes/v1/pending/pending/reject', {
    ...post, body: JSON.stringify({ expectedDeviceIdentityFingerprint }),
  })
  assert.equal((await reject('wrong')).status, 400)
  assert.deepEqual(rejected, [])
  assert.equal((await reject(reference.deviceIdentityFingerprint)).status, 200)
  assert.deepEqual(rejected, [createHash('sha256').update(ticket).digest('hex')])
  assert.deepEqual((await adapter.load())?.pending, [])
})
