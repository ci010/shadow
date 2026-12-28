import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { SecretKey } from '@number0/iroh'
import { Hono } from 'hono'
import { createMainCluster } from '../../cluster/main-cluster.ts'
import { InMemoryRegistrySnapshotAdapter } from '../../cluster/persistence.ts'
import { encodeInvitation, parseIrohInvitation, parseIrohTarget, redeemInvitation, relayAdmin } from './admission.ts'
import { createDeviceController } from './controller.ts'
import { dialDevice, startDiscovery } from './discovery.ts'
import { DATA_ALPN, localAddresses, openDeviceEndpoint } from './endpoint.ts'

const host = '127.0.0.1'
const options = (accept: boolean) => ({ secretKey: randomBytes(32), accept, host })
const target = { kind: 'iroh' as const, endpointId: 'a'.repeat(64), addresses: ['192.168.1.11:23001'] }
const offer = () => ({ version: 1 as const, pin: '123456', offerId: 'test', expiresAt: new Date(Date.now() + 60_000).toISOString() })

test('LAN invitations carry no ticket, do not fetch, and cannot smuggle public destinations', async t => {
  const text = encodeInvitation(offer(), target)
  const invitation = await redeemInvitation(text, SecretKey.generate(), t.signal, async () => assert.fail('unexpected fetch'))
  assert.deepEqual(invitation.transport, target)
  for (const addresses of [[], ['0.0.0.0:1'], ['1.1.1.1:443'], ['localhost:42'], ['172.32.0.1:42'], ['10.0.0.1:65536'], ['127.0.0.1:0']]) {
    assert.throws(() => parseIrohTarget({ ...target, addresses }))
  }
  assert.throws(() => parseIrohTarget({ ...target, relayUrl: 'https://relay.iroh.network' }))
  assert.throws(() => encodeInvitation(offer(), { ...target, relayUrl: 'https://relay.test' }))
  assert.throws(() => encodeInvitation(offer(), { ...target, admissionTicket: 'a'.repeat(43) }))
  assert.throws(() => parseIrohTarget({ ...target, admissionTicket: 'a'.repeat(43) }))
  for (const bad of ['0.0.0.0', '::', '8.8.8.8', 'localhost']) {
    await assert.rejects(openDeviceEndpoint({ ...options(true), host: bad }), /private IPv4/)
  }
})

test('IPv4 Child can still dial pinned Main when IPv6-only relay Auth is unreachable', { timeout: 6000 }, async t => {
  const main = await openDeviceEndpoint(options(true))
  t.after(() => main.close())
  const direct = { ...target, endpointId: main.id().toString(), addresses: localAddresses(main) }
  const remote = { ...direct, relayUrl: 'https://[2001:db8::1]:9443', admissionTicket: 'a'.repeat(43) }
  const text = encodeInvitation(offer(), remote)
  const key = SecretKey.generate()
  const offline = async (url: string): Promise<Response> => {
    assert.equal(new URL(url).origin, 'https://[2001:db8::1]:8443')
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('no IPv6 route'), { code: 'ENETUNREACH' }) })
  }
  const { transport } = await redeemInvitation(text, key, t.signal, offline)
  assert.deepEqual(transport, direct)
  await assert.rejects(redeemInvitation(text, key, t.signal, async () => new Response(null, { status: 403 })), /403/)
  await assert.rejects(redeemInvitation(encodeInvitation(offer(), { ...remote, addresses: [] }), key, t.signal, offline), /fetch failed/)
  const child = await openDeviceEndpoint({ ...options(false), secretKey: key.toBytes(), relayUrl: transport.relayUrl })
  t.after(() => child.close())
  const [outgoing, incoming] = await Promise.all([dialDevice(child, parseIrohTarget(transport), DATA_ALPN, t.signal), (async () => {
    const next = await main.acceptNext()
    assert.ok(next)
    return (await next.accept()).connect()
  })()])
  assert.ok(outgoing.remoteId().equals(main.id()))
  assert.ok(incoming.remoteId().equals(key.public()))
  outgoing.close(0n, Buffer.alloc(0))
})

test('known endpoint discovery recovers a stale port and negotiates data ALPN', { timeout: 6000 }, async t => {
  const main = await openDeviceEndpoint(options(true))
  t.after(() => main.close())
  const child = await openDeviceEndpoint(options(false))
  t.after(() => child.close())
  assert.ok(main.boundSockets().every(a => /^(127\.0\.0\.1|\[::1\]):/.test(a)))
  assert.match(localAddresses(main)[0], /^127\.0\.0\.1:\d+$/)
  const stop = startDiscovery(main)
  t.after(stop)
  const stale = { ...target, endpointId: main.id().toString(), addresses: [host + ':1'] }
  const [outgoing, incoming] = await Promise.all([dialDevice(child, stale, DATA_ALPN, t.signal), (async () => {
    const next = await main.acceptNext()
    assert.ok(next)
    return (await next.accept()).connect()
  })()])
  assert.deepEqual(Buffer.from(incoming.alpn()), DATA_ALPN)
  assert.ok(outgoing.remoteId().equals(main.id()))
  outgoing.close(0n, Buffer.alloc(0))
  stop()
  const cancel = new AbortController()
  const dial = dialDevice(child, { ...stale, endpointId: SecretKey.generate().public().toString() }, DATA_ALPN, cancel.signal)
  setTimeout(() => cancel.abort(), 20)
  await assert.rejects(dial, { name: 'AbortError' })
})

test('a direct dial can rediscover Main after the first unanswered query without waiting for the dial timeout', { timeout: 9000 }, async t => {
  const main = await openDeviceEndpoint(options(true))
  t.after(() => main.close())
  const child = await openDeviceEndpoint(options(false))
  t.after(() => child.close())
  const stale = { ...target, endpointId: main.id().toString(), addresses: [host + ':1'] }
  // Only begin listening after the first 750 ms + 500 ms lookup has expired.
  const timer = setTimeout(() => { t.after(startDiscovery(main)) }, 1700)
  t.after(() => clearTimeout(timer))
  const [client, server] = await Promise.all([dialDevice(child, stale, DATA_ALPN, t.signal), (async () => {
    const next = await main.acceptNext()
    assert(next)
    return (await next.accept()).connect()
  })()])
  assert.ok(client.remoteId().equals(main.id()) && server.remoteId().equals(child.id()))
  client.close(0n, Buffer.alloc(0))
})

for (const offlineRelay of [false, true]) {
  test(`issue LAN invitation without a working relay (configured=${offlineRelay})`, async t => {
    const admin = relayAdmin('https://relay.test', 'a'.repeat(32), async () => { throw new Error('offline') })
    const controller = createDeviceController({ mainId: target.endpointId, addresses: () => target.addresses,
      relay: offlineRelay ? { dbPath: ':memory:', admin } : undefined })
    t.after(() => controller.close())
    const cluster = await createMainCluster({ clientKey: () => 'desktop', irohPairing: controller.pairing,
      snapshotAdapter: new InMemoryRegistrySnapshotAdapter(),
      localHello: { implementationVersion: 'test', protocolMajor: 1, protocolMinor: 0, features: [] },
      authorizeOfferCreation: () => true, authorizeNodeAdministration: () => false })
    t.after(() => cluster.closeNodeConnections())
    controller.attach(cluster)
    if (offlineRelay) await assert.rejects(controller.reconcile(), /incomplete/)
    else await controller.reconcile()
    const app = new Hono()
    for (const mount of cluster.plugins) mount(app)
    const response = await app.request('/pair/v2/offers', { method: 'POST' })
    assert.equal(response.status, 201)
    assert.deepEqual(parseIrohInvitation((await response.json()).invitation).transport, target)
  })
}

test('phone authorizations join the private relay only, never the device registry', async t => {
  let roster: string[] = []
  const phone = 'b'.repeat(64)
  const phones = [phone]
  const admin = relayAdmin('https://relay.test', 'a'.repeat(32), async (url, init) => {
    assert.ok(url.endsWith('/sync'))
    roster = JSON.parse(String(init.body)).endpoints
    return Response.json({ ok: true })
  })
  const controller = createDeviceController({ mainId: target.endpointId, addresses: () => target.addresses,
    phonePeers: () => phones, relay: { dbPath: ':memory:', admin } })
  t.after(() => controller.close())
  const cluster = await createMainCluster({ snapshotAdapter: new InMemoryRegistrySnapshotAdapter(),
    irohPairing: controller.pairing, clientKey: () => 'desktop', authorizeOfferCreation: () => true,
    authorizeNodeAdministration: () => false,
    localHello: { implementationVersion: 'test', protocolMajor: 1, protocolMinor: 0, features: [] } })
  t.after(() => cluster.closeNodeConnections())
  controller.attach(cluster)
  await controller.reconcile()
  assert.deepEqual(roster, [target.endpointId, phone])
  assert.deepEqual(cluster.registry.getApprovedNodes(), [])
  phones.pop()
  await controller.reconcile()
  assert.deepEqual(roster, [target.endpointId])
})

test('explicit relay retirement retries lost cancellation, clears roster and stops resync', async t => {
  const rosters: string[][] = [], cancellations: string[] = []
  const admin = relayAdmin('https://relay.test', 'a'.repeat(32), async (url, init) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/sync')) rosters.push(body.endpoints)
    if (url.endsWith('/cancel')) {
      cancellations.push(body.ticketHash)
      if (cancellations.length === 1) throw new Error('offline')
    }
    return Response.json({ ok: true })
  })
  const controller = createDeviceController({ mainId: target.endpointId, addresses: () => target.addresses,
    relay: { dbPath: ':memory:', admin } })
  t.after(() => controller.close())
  const cluster = await createMainCluster({ snapshotAdapter: new InMemoryRegistrySnapshotAdapter(),
    irohPairing: controller.pairing, clientKey: () => 'desktop', authorizeOfferCreation: () => true,
    authorizeNodeAdministration: () => false,
    localHello: { implementationVersion: 'test', protocolMajor: 1, protocolMinor: 0, features: [] } })
  t.after(() => cluster.closeNodeConnections())
  controller.attach(cluster)
  await controller.reconcile()
  const app = new Hono()
  for (const mount of cluster.plugins) mount(app)
  const response = await app.request('/pair/v2/offers', { method: 'POST' })
  assert.ok(parseIrohInvitation((await response.json()).invitation).transport.admissionTicket)
  await assert.rejects(controller.retireRelay(), /incomplete/)
  await controller.reconcile()
  assert.deepEqual(rosters.at(-1), [target.endpointId])
  await Promise.all([controller.retireRelay(), controller.retireRelay()])
  assert.deepEqual(rosters.at(-1), [])
  assert.equal(cancellations.length, 2)
  assert.equal(cancellations[0], cancellations[1])
  await assert.rejects(controller.reconcile(), /offline/)
})


test('a disabled Main restarts by reconciling an empty roster and cancelling outstanding relay tickets', async t => {
  const rosters: string[][] = [], cancelled: string[] = []
  const admin = relayAdmin('https://relay.test', 'a'.repeat(32), async (url, init) => {
    const message = JSON.parse(String(init.body))
    if (url.endsWith('/sync')) rosters.push(message.endpoints)
    if (url.endsWith('/cancel')) cancelled.push(message.ticketHash)
    return Response.json({ ok: true })
  })
  const { root } = await (await import('../../folders/test-fixtures.ts')).folderFixture(t)
  const dbPath = (await import('node:path')).join(root, 'private.sqlite')
  const create = () => createDeviceController({ mainId: target.endpointId, addresses: () => target.addresses, relay: { dbPath, admin } })
  const cluster = await createMainCluster({ snapshotAdapter: new InMemoryRegistrySnapshotAdapter(),
    clientKey: () => 'desktop', authorizeOfferCreation: () => true,
    localHello: { implementationVersion: 'test', protocolMajor: 1, protocolMinor: 0, features: [] } })
  t.after(() => cluster.closeNodeConnections())
  const active = create()
  active.attach(cluster)
  try {
    await active.reconcile()
    await active.pairing.issue(offer(), t.signal, 't'.repeat(43))
    assert.deepEqual(rosters.at(-1), [target.endpointId])
  } finally { await active.close() }
  const disabled = create()
  disabled.attach(cluster, true)
  try {
    await disabled.reconcile()
    assert.deepEqual(rosters.at(-1), [])
    assert.equal(cancelled.length, 1)
    await assert.rejects(disabled.pairing.issue(offer(), t.signal, 'x'.repeat(43)))
  } finally { await disabled.close() }
})
