import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Connection, Endpoint } from '@number0/iroh'
import { Hono } from 'hono'
import { folderFixture } from '../../folders/test-fixtures.ts'
import { GatewayClientAddressRegistry } from '../../gateway/server.ts'
import { localAddresses, openLoopbackEndpointForTest, PHONE_ALPN } from '../../network/iroh/endpoint.ts'
import { phonePath } from '../../network/iroh/phone.ts'
import { MainMobileNetwork } from './mobile-network.ts'

test('phone status displays a sole bidirectional IP path after restart without inferring a relay or ambiguous path', () => {
  const ip = { isSelected: false, isIp: true, isRelay: false,
    stats: { udpTxBytes: 20, udpRxBytes: 30 } } as ReturnType<Connection['paths']>[number]
  const relay = { ...ip, isIp: false, isRelay: true }
  assert.equal(phonePath([ip]), 'direct')
  assert.equal(phonePath([{ ...ip, stats: { ...ip.stats, udpRxBytes: 0 } }]), 'connecting')
  assert.equal(phonePath([]), 'connecting')
  assert.equal(phonePath([ip, relay]), 'connecting')
  assert.equal(phonePath([relay]), 'connecting')
  assert.equal(phonePath([ip, { ...relay, isSelected: true }]), 'relay')
})

const origin = 'Origin: https://localhost\r\n'
async function http(conn: Connection, path: string, options: { method?: string; token?: string; body?: object; headers?: string } = {}) {
  const { send, recv } = await conn.openBi()
  const body = options.body ? JSON.stringify(options.body) : ''
  const auth = options.token ? `Authorization: Bearer ${options.token}\r\n` : ''
  const request = `${options.method ?? (body ? 'POST' : 'GET')} ${path} HTTP/1.1\r\nHost: 127.0.0.1:31256\r\n${origin}${auth}${options.headers ?? 'Connection: close\r\n'}Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`
  await send.writeAll(Buffer.from(request))
  let result = ''
  while (true) {
    const bytes = await recv.read(65536)
    if (!bytes.length) break
    result += Buffer.from(bytes).toString()
    if (result.startsWith('HTTP/1.1 101') && result.includes('\r\n\r\n')) break
  }
  await send.finish()
  return { status: Number(result.split(' ')[1]), result, json: () => JSON.parse(result.split('\r\n\r\n')[1]) }
}

test('raw phone streams: LAN pairing, isolated grants and WS, restore and revoke without legacy HTTP', { timeout: 15000 }, async t => {
  const { root } = await folderFixture(t)
  async function open(accept: boolean) {
    const endpoint = await openLoopbackEndpointForTest({ accept, secretKey: randomBytes(32) })
    t.after(() => endpoint.close())
    return endpoint
  }
  const server = await open(true), a = await open(false), b = await open(false)
  const target = { kind: 'iroh' as const, endpointId: server.id().toString(), addresses: localAddresses(server) }
  let roster: string[] = []
  const main = new Hono(), clientAddresses = new GatewayClientAddressRegistry()
  let opened = 0
  const options = { main, clientAddresses, configPath: join(root, 'mobile.json'), launchCredential: 'test-only',
    live: { hub: { connectSocket() { opened++ } }, authorizeTopic: () => false } }
  function start() {
    const network = new MainMobileNetwork(options)
    network.attachIroh({ target: () => target, phoneRosterChanged: () => { roster = network.phonePeers() } })
    t.after(() => network.shutdown())
    return network
  }
  let network = start()
  main.get('/api/media', c => c.json({ allowed: network.authorizeMain(c.req.raw) }))
  async function admin(path: string, method: string) {
    const app = new Hono()
    network.plugin()(app)
    const request = new Request(`http://127.0.0.1/nodes/v1/mobile/${path}`, { method, headers: { authorization: 'Bearer test-only' } })
    clientAddresses.capture(request, { transport: 'tcp', hostname: '127.0.0.1' })
    const response = await app.request(request)
    assert.equal(response.status, 200)
    return response.json()
  }
  async function connect(peer: Endpoint) {
    const [client, accepted] = await Promise.all([peer.connect(server.addr(), PHONE_ALPN), server.acceptNext().then(x => x!.accept()).then(x => x.connect())])
    void network.servePhone(accepted).catch(error => { if (accepted.closeReason() === null) throw error })
    return client
  }
  const settings = await admin('settings', 'GET')
  assert.equal(settings.irohAvailable, true)
  assert.equal(settings.enabled, false)
  const invite = await admin('iroh/pairing', 'POST')
  assert.deepEqual(invite.target, target)
  assert.match(invite.code, /^([A-F0-9]{4}-){5}[A-F0-9]{4}$/)
  const ca = await connect(a), cb = await connect(b)
  const preflight = await http(ca, '/mobile/v1/pair', { method: 'OPTIONS', headers: 'Connection: close\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Private-Network: true\r\n' })
  assert.equal(preflight.status, 204)
  assert.match(preflight.result, /access-control-allow-private-network: true/i)
  async function pair(conn: Connection, code: string) {
    const response = await http(conn, '/mobile/v1/pair', { body: { code } })
    assert.equal(response.status, 200, response.result)
    return response.json().accessToken as string
  }
  const lostGrant = await pair(ca, invite.code)
  const lostTicket = (await http(ca, '/mobile/v1/resource-ticket', { token: lostGrant, body: { path: '/api/media' } })).json().url
  assert.equal((await http(ca, '/mobile/v1/pair', { body: { code: invite.code } })).status, 401)
  assert.equal((await http(ca, '/mobile/v1/session', { token: lostGrant })).status, 200)
  const token = await pair(ca, (await admin('iroh/pairing', 'POST')).code)
  assert.equal(network.state().irohSessions.length, 1)
  assert.equal((await http(ca, '/mobile/v1/session', { token: lostGrant })).status, 401)
  assert.equal((await http(ca, lostTicket)).status, 401)
  assert.deepEqual(roster, [a.id().toString()])
  assert.equal((await http(cb, '/mobile/v1/pair', { body: { code: invite.code } })).status, 401)
  const second = await pair(cb, (await admin('iroh/pairing', 'POST')).code)
  assert.equal((await http(cb, '/mobile/v1/session', { token })).status, 401)
  assert.equal((await http(ca, '/nodes/v1/mobile/settings', { token })).status, 403)
  assert.deepEqual((await http(ca, '/mobile/v1/iroh/target', { token })).json(), target)
  // Keep-alive reuses the same stream, not the previous request's authorization.
  const keepAlive = await ca.openBi()
  const request = `GET /mobile/v1/session HTTP/1.1\r\nHost: 127.0.0.1:31256\r\n${origin}`
  await keepAlive.send.writeAll(Buffer.from(`${request}Authorization: Bearer ${token}\r\n\r\n`))
  let text = ''
  while (!text.includes('"expiresAt":null}')) {
    const bytes = await keepAlive.recv.read(4096)
    assert.ok(bytes.length)
    text += Buffer.from(bytes).toString()
  }
  await keepAlive.send.writeAll(Buffer.from(`${request}Connection: close\r\n\r\n`))
  await keepAlive.send.finish()
  while (true) {
    const bytes = await keepAlive.recv.read(4096)
    if (!bytes.length) break
    text += Buffer.from(bytes).toString()
  }
  assert.match(text, /HTTP\/1.1 401/)
  const ticket = (await http(ca, '/mobile/v1/resource-ticket', { token, body: { path: '/api/media' } })).json().url
  assert.match(ticket, /^\/api\/media\?ticket=/)
  assert.equal((await http(cb, ticket)).status, 401)
  assert.deepEqual((await http(ca, ticket)).json(), { allowed: true })
  const { proof, protocol } = (await http(ca, '/api/live/ws', { token, method: 'POST' })).json()
  const headers = `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Protocol: ${protocol}, ${proof}\r\n`
  assert.notEqual((await http(cb, '/api/live/ws', { headers })).status, 101)
  assert.equal(opened, 0)
  assert.equal((await http(ca, '/api/live/ws', { headers })).status, 101)
  assert.equal(opened, 1)
  assert.notEqual((await http(ca, '/api/live/ws', { headers })).status, 101)
  assert.equal(opened, 1)
  await network.shutdown()
  network = start()
  const restored = await connect(a)
  assert.equal((await http(restored, '/mobile/v1/session', { token })).status, 200)
  const [session] = network.state().irohSessions
  assert.equal(session.path, 'direct')
  // Force-stop does not send a QUIC close. Reopen from a new UDP port with
  // the same test identity; the previous transport must not mask the live one.
  const relaunched = await openLoopbackEndpointForTest({ accept: false, secretKey: a.secretKey().toBytes() })
  t.after(() => relaunched.close())
  const replacement = await connect(relaunched)
  assert.equal((await http(replacement, '/mobile/v1/session', { token })).status, 200)
  await restored.closed()
  assert.deepEqual(network.state().irohSessions[0], session)
  await admin(`iroh/sessions/${session.id}`, 'DELETE')
  await replacement.closed()
  assert.deepEqual(roster, [b.id().toString()])
  const signOut = await connect(b)
  assert.equal((await http(signOut, '/mobile/v1/session', { method: 'DELETE', token: second })).status, 204)
  await signOut.closed()
  assert.deepEqual(roster, [])
  assert.equal((await http(await connect(a), '/mobile/v1/session', { token })).status, 401)
})
