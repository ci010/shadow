import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { SecretKey } from '@number0/iroh'
import { Agent, getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici'
import { encodeInvitation, hashTicket, redeemInvitation, relayAdmin, RelayRevisionConflict } from './admission.ts'

const origin = 'https://relay.test:9443'
const auth = 'https://relay.test:8443'
const synthetic = 'fixture-'.repeat(5)

test('device traffic uses a per-request direct transport; every other fetch keeps the application dispatcher', async t => {
  const application = getGlobalDispatcher()
  const actions: string[] = []
  const agents: Agent[] = []
  const ticket = 't'.repeat(43)
  const client = relayAdmin(origin, synthetic)
  const key = SecretKey.generate()
  const offer = encodeInvitation({ version: 1, pin: '123456', offerId: 'local', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    { kind: 'iroh', endpointId: 'a'.repeat(64), relayUrl: origin, admissionTicket: ticket })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit & { dispatcher: Agent }) => {
    const target = new URL(url)
    assert.equal(target.origin, auth)
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.signal?.aborted, false)
    assert.ok(init.dispatcher instanceof Agent)
    assert.notEqual(init.dispatcher, application)
    assert.equal(getGlobalDispatcher(), application)
    assert.equal(init.dispatcher.destroyed, false)
    agents.push(init.dispatcher)
    actions.push(target.pathname)
    const proof = ['/v1/redeem', '/v1/receipt'].includes(target.pathname)
    assert.equal(new Headers(init.headers).has('authorization'), !proof)
    if (target.pathname === '/v1/redeem') throw new TypeError('lost reply')
    if (target.pathname === '/v1/sync') return new Response(null, { status: 409 })
    return Response.json({ ok: true })
  })
  await client.check(t.signal)
  await client.reserve(ticket, Date.now() + 60_000, t.signal)
  await redeemInvitation(offer, key, t.signal)
  await client.cancel(hashTicket(ticket), t.signal)
  await assert.rejects(client.sync(1, [], t.signal), RelayRevisionConflict)
  await assert.rejects(client.check(AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(actions, ['/v1/check', '/v1/tickets', '/v1/redeem', '/v1/receipt', '/v1/cancel', '/v1/sync'])
  assert.equal(new Set(agents).size, actions.length)
  assert.ok(agents.every(agent => agent.destroyed))
  assert.equal(getGlobalDispatcher(), application)
})

test('native fetch sends only Relay Auth to the direct TLS socket, never falls back to the application route', { timeout: 10_000 }, async t => {
  // No external network, DNS, certificate exception, or fixed listening port.
  // Send the actual request to a local TLS sink and reject its handshake.
  let hellos = 0
  const server = createServer(socket => {
    socket.once('data', data => { if (data[0] === 0x16) hellos++; socket.destroy() })
    socket.on('error', () => {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const local = `https://127.0.0.1:${address.port}`
  const previous = getGlobalDispatcher()
  const app = new MockAgent()
  app.disableNetConnect()
  app.get(local).intercept({ method: 'POST', path: '/v1/check' }).reply(200, { ok: true }).times(2)
  setGlobalDispatcher(app)
  t.after(async () => {
    setGlobalDispatcher(previous)
    await app.close()
    server.close()
  })
  const real = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(url, auth + '/v1/check')
    return real(local + '/v1/check', init)
  })
  const business = () => fetch(auth + '/v1/check', { method: 'POST' }).then(r => r.json())
  assert.deepEqual(await business(), { ok: true })
  await assert.rejects(relayAdmin(origin, synthetic).check(t.signal), TypeError)
  assert.equal(hellos, 1)
  assert.equal(getGlobalDispatcher(), app)
  assert.deepEqual(await business(), { ok: true })
  app.assertNoPendingInterceptors()
})
