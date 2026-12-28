import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type RequestListener } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Hono } from 'hono'
import { SecretKey, type Endpoint } from '@number0/iroh'
import { AtomicDeviceCredentialReferenceStore } from '../../cluster/device-credential-reference-store.ts'
import { ProtectedEd25519DeviceCredentialProvider } from '../../cluster/device-credentials.ts'
import { createMainCluster } from '../../cluster/main-cluster.ts'
import { AtomicFileRegistrySnapshotAdapter } from '../../cluster/persistence.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { createRelayAuth } from '../relay-auth/server.ts'
import { parseIrohInvitation, redeemInvitation, relayAdmin, relayOrigin, type RelayFetch } from './admission.ts'
import { RelayController } from './controller.ts'
import { receivePresentation, submitPresentation } from './enrollment.ts'
import { openLoopbackEndpointForTest, SHADOW_ALPN } from './endpoint.ts'

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', () => resolve()))
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

async function pair(main: Endpoint, child: Endpoint) {
  return Promise.all([child.connect(main.addr(), SHADOW_ALPN), (async () => {
    const incoming = await main.acceptNext()
    assert.ok(incoming)
    return (await incoming.accept()).connect()
  })()])
}

test('Relay origin and invitation parser never accept credentials, alternate protocols or account fields', () => {
  for (const bad of ['https://u@relay.test', 'https://relay.test/path', 'http://relay.test', 'https://relay.test:8443', 'https://relay.test?secret',
    'https://relay.test:9444', 'https://relay.test:7842', 'https://relay.test:09443', 'https://bad..test:9443',
    'https://relay.test:9443#', 'https://relay.test:9443/.', 'https://u@relay.test:9443', 'https://x.n0.computer:9443']) {
    assert.throws(() => relayOrigin(bad))
  }
  const fields = { version: 2, offerId: 'test', expiresAt: new Date(Date.now() + 5000).toISOString(), pin: '123456',
    transport: { kind: 'iroh', endpointId: 'a'.repeat(64), relayUrl: 'https://relay.test', admissionTicket: 'b'.repeat(43) } }
  const encode = (obj: object) => 'shadow-child:v2:' + Buffer.from(JSON.stringify(obj)).toString('base64url')
  assert.deepEqual(parseIrohInvitation(encode(fields)), fields)
  assert.throws(() => parseIrohInvitation(encode(fields), Date.now() + 6000), /expired/)
  assert.throws(() => parseIrohInvitation(encode({ ...fields, member: 'bob' })))
  assert.throws(() => parseIrohInvitation(encode({ ...fields, transport: { ...fields.transport, token: 'never' } })))
})

test('one invitation: real QUIC presentation, approval after timeout and restart, then offline revocation', { timeout: 30_000 }, async t => {
  const secret = () => randomBytes(32).toString('base64url')
  const adminToken = secret(), callbackToken = secret()
  let time = Date.now() - 5000
  const newDb = () => createRelayAuth({ dbPath: ':memory:', adminToken, callbackToken, now: () => time })
  let auth = newDb()
  t.after(() => auth.close())
  const api = await listen(t, (req, res) => auth.publicHandler(req, res))
  const check = await listen(t, (req, res) => auth.internalHandler(req, res))
  const allowed = async (endpoint: Endpoint) => (await fetch(check + '/internal/check', { method: 'POST',
    headers: { authorization: `Bearer ${callbackToken}`, 'x-iroh-endpoint-id': endpoint.id().toString() } })).text()
  let offline = false
  const send: RelayFetch = async (url, init) => {
    assert.equal(new URL(url).origin, 'https://relay.test:8443')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).has('authorization'), !/\/(redeem|receipt)$/.test(url))
    assert.doesNotMatch(String(init.body), /"pin"|"displayName"|"offerId"/)
    if (offline) throw new Error('test: offline')
    return fetch(api + new URL(url).pathname, init)
  }
  const main = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: true })
  t.after(() => main.close())
  const child = await openLoopbackEndpointForTest({ secretKey: randomBytes(32), accept: false })
  t.after(() => child.close())
  const signal = t.signal
  await withTempWorkspace(async root => {
    const start = async () => {
      const admin = relayAdmin('https://relay.test:9443/', adminToken, send)
      const controller = new RelayController(join(root, 'journal.sqlite'), main.id().toString(), admin)
      const adapter = new AtomicFileRegistrySnapshotAdapter(join(root, 'registry.json'))
      const cluster = await createMainCluster({ snapshotAdapter: adapter,
        clientKey: req => controller.pairing.peer(req) ?? 'desktop', irohPairing: controller.pairing,
        localHello: { implementationVersion: 'test', protocolMajor: 1, protocolMinor: 0, features: [] },
        authorizeOfferCreation: () => true, authorizeNodeAdministration: () => false })
      const app = new Hono()
      for (const mount of cluster.plugins) mount(app)
      controller.attach(cluster)
      await controller.reconcile()
      return { app, controller, cluster, adapter, async stop() { await controller.close(); await cluster.closeNodeConnections() } }
    }
    let host = await start()
    try {
      assert.equal(await allowed(main), 'true')
      assert.equal(await allowed(child), 'false')
      async function invite() {
        const response = await host.app.request('/pair/v2/offers', { method: 'POST' })
        assert.equal(response.status, 201)
        const { invitation } = await response.json()
        const decoded = parseIrohInvitation(invitation)
        assert.equal(decoded.transport.relayUrl, 'https://relay.test:9443')
        assert.equal(JSON.stringify(decoded).includes(adminToken), false)
        return invitation as string
      }
      const stale = await invite()
      const text = await invite()
      const invitation = await redeemInvitation(text, child.secretKey(), signal, async (url, init) => {
        const res = await send(url, init)
        if (url.endsWith('/redeem')) {
          await res.body?.cancel()
          throw new Error('test: response lost after redemption')
        }
        return res
      })
      await assert.rejects(redeemInvitation(text, SecretKey.generate(), signal, send), /403/)
      assert.equal(await allowed(child), 'true')
      const [outbound, inbound] = await pair(main, child)
      const keys = new Map<string, Uint8Array>()
      const credentialProvider = new ProtectedEd25519DeviceCredentialProvider({ providerId: 'fake',
        async load(id) { return keys.get(id) ?? null }, async save(id, data) { keys.set(id, data) } })
      const [result] = await Promise.all([
        submitPresentation(child, outbound, invitation, { credentialProvider, localNodeId: 'child', displayName: 'Laptop',
          referenceStore: new AtomicDeviceCredentialReferenceStore(join(root, 'reference.json')) }, signal),
        receivePresentation(inbound, host.controller, req => host.app.fetch(req), signal),
      ])
      assert.equal(host.cluster.registry.listNodes().length, 0)
      await host.stop()
      host = await start()
      await assert.rejects(redeemInvitation(stale, child.secretKey(), signal, send), /403/)
      time += 11 * 60_000
      assert.equal(await allowed(child), 'false') // Temporary relay grant expired. Pending did not.
      const pending = host.cluster.registry.getPending()[0]
      assert.equal(pending.iroh?.endpointId, child.id().toString())
      await host.cluster.approve({ pendingId: result.pendingId, credentialId: result.reference.credentialId,
        expectedDeviceIdentityFingerprint: result.reference.deviceIdentityFingerprint })
      await host.controller.reconcile()
      assert.equal(await allowed(child), 'true')
      auth.close()
      auth = newDb()
      assert.equal(await allowed(child), 'false')
      await host.controller.reconcile()
      assert.equal(await allowed(child), 'true')
      const [direct, remote] = await pair(main, child)
      host.controller.trackApproved(remote, 'child')
      offline = true
      const save = host.adapter.save
      host.adapter.save = async () => { throw new Error('test: disk full') }
      await assert.rejects(host.cluster.revoke('child'), /disk full/)
      await direct.closed()
      host.adapter.save = save
      await host.cluster.revoke('child')
      await assert.rejects(host.controller.reconcile(), /incomplete/)
      assert.equal(host.controller.status, 'retrying')
      assert.equal(await allowed(child), 'true') // Cloud update pending, not local access.
      await host.stop()
      offline = false
      host = await start()
      assert.equal(await allowed(child), 'false')
      assert.equal(await allowed(main), 'true')
      assert.equal(host.cluster.registry.getNodeState('child'), 'revoked')
    } finally { await host.stop() }
  })
})

test('a rejected roster revision stops retries and is not skipped by restarting Main', async () => {
  await withTempWorkspace(async root => {
    const revisions: number[] = []
    const admin = relayAdmin('https://relay.test', randomBytes(32).toString('base64url'), async (_url, init) => {
      revisions.push(JSON.parse(String(init.body)).revision)
      return Response.json({ ok: false }, { status: 409 })
    })
    const main = SecretKey.generate().public().toString()
    for (let i = 0; i < 2; ++i) {
      const controller = new RelayController(join(root, 'journal.sqlite'), main, admin)
      const cluster = await createMainCluster({ snapshotAdapter: new AtomicFileRegistrySnapshotAdapter(join(root, 'registry.json')),
        clientKey: () => 'desktop', irohPairing: controller.pairing,
        localHello: { implementationVersion: 'test', protocolMajor: 1, protocolMinor: 0, features: [] },
        authorizeOfferCreation: () => false })
      try {
        controller.attach(cluster)
        await assert.rejects(controller.reconcile(), /snapshot conflict/)
        assert.equal(controller.status, 'conflict')
      } finally { await controller.close(); await cluster.closeNodeConnections() }
    }
    assert.deepEqual(revisions, [1, 1])
  })
})
