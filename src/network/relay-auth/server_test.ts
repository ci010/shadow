import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createRelayAuth, relayListeners } from './server.ts'

test('native IPv6 management never exposes the internal callback or listens on IPv4', async t => {
  for (const host of ['::', '::1']) {
    assert.deepEqual(relayListeners(host), { external: { host, port: 8443, ipv6Only: true }, internal: { host: '127.0.0.1', port: 8787 } })
  }
  assert.equal(relayListeners().internal.host, '127.0.0.1')
  assert.equal(relayListeners('0.0.0.0').internal.host, '0.0.0.0')
  assert.throws(() => relayListeners('::ffff:0.0.0.0'), /Invalid bind/)
  const auth = createRelayAuth({ dbPath: ':memory:', adminToken: 'test-admin', callbackToken: 'test-callback' })
  const { external } = relayListeners('::1')
  const server = createServer(auth.publicHandler)
  t.after(() => { server.close(); auth.close() })
  server.listen({ ...external, port: 0 })
  try { await once(server, 'listening') } catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes((error as NodeJS.ErrnoException).code ?? '')) return t.skip('No IPv6 loopback')
    throw error
  }
  const base = `http://[::1]:${(server.address() as AddressInfo).port}`
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin' }
  const post = (path: string) => fetch(base + path, { method: 'POST', headers, body: '{}' })
  assert.equal((await post('/v1/check')).status, 200)
  assert.equal((await post('/internal/check')).status, 404)
})

const adminToken = 'fixture-admin'
const callbackToken = 'fixture-callback'
const initial = 1_800_000_000_000

function invitation() {
  const ticket = randomBytes(32).toString('base64url')
  const ticketHash = createHash('sha256').update(ticket).digest('hex')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const endpointId = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
  const message = `shadow-relay-admit-v1\n${ticket}\n${endpointId}`
  const signature = sign(null, Buffer.from(message), privateKey).toString('base64url')
  return {
    endpointId, issue: { ticketHash, expiresAt: initial + 300_000 },
    redeem: { ticket, endpointId, signature }, cancel: { ticketHash },
  }
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(process.cwd(), '.test-relay-auth-'))
  let time = initial
  const opts = { dbPath: join(dir, 'db.sqlite'), adminToken, callbackToken, now: () => time }
  let auth = createRelayAuth(opts)
  const listeners = [] as ReturnType<typeof createServer>[]
  t.after(() => {
    for (const server of listeners) server.close()
    auth.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function serve(handler: RequestListener) {
    const server = createServer(handler).listen(0, '127.0.0.1')
    listeners.push(server)
    await once(server, 'listening')
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const external = await serve((req, res) => auth.publicHandler(req, res))
  const internal = await serve((req, res) => auth.internalHandler(req, res))
  async function post(route: string, data: unknown, token = route === 'redeem' ? '' : adminToken) {
    const response = await fetch(`${external}/v1/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(data),
    })
    assert.deepEqual(await response.json(), { ok: response.status === 200 })
    return response.status
  }
  async function check(id: string, token = callbackToken, base = internal) {
    const response = await fetch(`${base}/internal/check`, {
      method: 'POST', headers: { 'X-Iroh-Endpoint-Id': id, Authorization: `Bearer ${token}` },
    })
    const text = await response.text()
    assert.equal(text === 'true', response.status === 200)
    return response.status
  }
  return {
    post, check, external, internal,
    sync: (revision: number, ...endpoints: string[]) => post('sync', { revision, endpoints }),
    advance(ms: number) { time += ms },
    restart() { auth.close(); auth = createRelayAuth(opts) },
  }
}

test('management check requires admin and an empty JSON object, without changing admissions or revision', async t => {
  const { post, sync, check, external } = await fixture(t)
  const a = invitation(), b = invitation()
  assert.equal(await sync(1, a.endpointId), 200)
  assert.equal(await post('tickets', b.issue), 200)
  assert.equal(await post('check', {}, ''), 403)
  assert.equal(await post('check', {}, callbackToken), 403)
  for (const data of [null, [], '', undefined, { endpoints: [] }]) assert.equal(await post('check', data), 400)
  assert.equal((await fetch(`${external}/v1/check`, { headers: { Authorization: `Bearer ${adminToken}` } })).status, 404)
  assert.equal(await post('check', {}), 200)
  assert.equal(await check(a.endpointId), 200)
  assert.equal(await check(b.endpointId), 403)
  assert.equal(await sync(1), 409)
  assert.equal(await sync(2), 200)
  assert.equal(await post('redeem', b.redeem), 200)
})

test('split routes, credentials and durable monotonically versioned snapshots', async t => {
  const { sync, check, post, internal, external, restart } = await fixture(t)
  const a = invitation().endpointId
  const b = invitation().endpointId
  assert.equal(await check(a), 403)
  assert.equal(await post('sync', { revision: 1, endpoints: [a] }, callbackToken), 403)
  assert.equal(await sync(0, a), 400)
  assert.equal(await sync(2, a, b), 200)
  restart()
  assert.equal(await sync(2, b, a), 200)
  assert.equal(await sync(2, b), 409)
  assert.equal(await sync(1), 409)
  assert.equal(await sync(3, b, b), 400)
  assert.equal(await sync(3, b, 'invalid'), 400)
  assert.equal(await check(a, adminToken), 403)
  assert.equal(await check(a.toUpperCase()), 403)
  assert.equal(await check(a, callbackToken, external), 404)
  assert.equal((await fetch(`${internal}/v1/sync`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } })).status, 403)
  assert.equal(await check(a), 200)
  assert.equal(await check(b), 200)
  assert.equal(await sync(3), 200)
  assert.equal(await check(a), 403)
  assert.equal(await check(b), 403)
})

test('canonical proof, atomic single use, restart and exact expiration', async t => {
  const { post, check, advance, restart } = await fixture(t)
  const { issue, redeem, endpointId } = invitation()
  assert.equal(await post('tickets', issue, ''), 403)
  assert.equal(await post('tickets', { ...issue, expiresAt: initial }), 400)
  assert.equal(await post('tickets', { ...issue, expiresAt: issue.expiresAt + 30_001 }), 400)
  assert.equal(await post('tickets', issue), 200)
  assert.equal(await post('redeem', { ...redeem, signature: redeem.signature + '=' }), 403)
  assert.equal(await post('redeem', { ...redeem, ticket: redeem.ticket + '=' }), 403)
  assert.equal(await post('redeem', { ...redeem, signature: invitation().redeem.signature }), 403)
  assert.equal(await post('redeem', { ...redeem, endpointId: invitation().endpointId }), 403)
  assert.equal(await check(endpointId), 403)
  assert.deepEqual((await Promise.all([post('redeem', redeem), post('redeem', redeem)])).sort(), [200, 403])
  restart()
  assert.equal(await post('tickets', issue), 400)
  assert.equal(await post('redeem', redeem), 403)
  assert.equal(await post('receipt', redeem, ''), 200)
  const other = invitation()
  assert.equal(await post('tickets', other.issue), 200)
  advance(300_000)
  assert.equal(await post('redeem', other.redeem), 403)
  advance(299_999)
  assert.equal(await check(endpointId), 200)
  advance(1)
  assert.equal(await check(endpointId), 403)
  assert.equal(await post('receipt', redeem, ''), 403)
})

test('cancel is ticket-scoped; approval consumes temporary status; re-admission cannot mask revocation', async t => {
  const { post, sync, check } = await fixture(t)
  const a = invitation(), b = invitation(), c = invitation(), d = invitation()
  for (const item of [a, b, c, d]) assert.equal(await post('tickets', item.issue), 200)
  assert.equal(await post('cancel', a.cancel), 200)
  assert.equal(await post('redeem', a.redeem), 403)
  assert.equal(await post('redeem', b.redeem), 200)
  assert.equal(await post('redeem', c.redeem), 200)
  assert.equal(await sync(1, c.endpointId, d.endpointId), 200)
  assert.equal(await check(b.endpointId), 200)
  assert.equal(await post('cancel', b.cancel), 200)
  assert.equal(await check(b.endpointId), 403)
  assert.equal(await post('redeem', d.redeem), 200)
  assert.equal(await check(c.endpointId), 200)
  assert.equal(await check(d.endpointId), 200)
  assert.equal(await sync(2), 200)
  assert.equal(await check(c.endpointId), 403)
  assert.equal(await check(d.endpointId), 403)
  assert.equal(await sync(3, c.endpointId), 200)
  assert.equal(await post('cancel', c.cancel), 200)
  assert.equal(await check(c.endpointId), 200)
})

test('reject weak and noncanonical public key encodings and large inputs', async t => {
  const { post, sync } = await fixture(t)
  for (const key of [
    '00'.repeat(32), '01' + '00'.repeat(31), 'ec' + 'ff'.repeat(30) + '7f',
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
    'ed' + 'ff'.repeat(30) + '7f', 'ff'.repeat(32),
  ]) {
    assert.equal(await sync(1, key), 400)
    const bytes = Buffer.from(key, 'hex')
    bytes[31] ^= 128
    assert.equal(await sync(1, bytes.toString('hex')), 400)
  }
  assert.equal(await post('tickets', { padding: 'a'.repeat(4096) }), 400)
})
