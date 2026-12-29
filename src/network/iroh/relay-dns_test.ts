import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import tls from 'node:tls'
import { checkRelayDns } from './relay-dns.ts'

const origin = 'https://relay.invalid:9443'

test('relay DNS check uses only the configured name and TLS port, no application dispatcher or credential', async t => {
  const destroy = t.mock.fn()
  const connect = t.mock.method(tls, 'connect', (options: tls.ConnectionOptions) => {
    const socket = Object.assign(new EventEmitter(), { authorized: true, destroy })
    queueMicrotask(() => socket.emit('secureConnect'))
    return socket
  })
  for (const address of ['https://[::1]', 'https://127.0.0.1:9443', 'https://user@relay.invalid',
    'https://relay.invalid:8443', 'http://relay.invalid', 'https://relay.iroh.network', origin + '/redirect']) {
    assert.equal(await checkRelayDns(address, t.signal), 'skipped')
  }
  assert.equal(await checkRelayDns(origin, AbortSignal.abort()), 'cancelled')
  assert.equal(connect.mock.callCount(), 0)
  for (const port of [9443, 443]) {
    assert.equal(await checkRelayDns(port === 443 ? 'https://relay.invalid' : origin, t.signal), 'verified')
    assert.deepEqual(connect.mock.calls.at(-1)!.arguments, [{ host: 'relay.invalid', servername: 'relay.invalid',
      port, rejectUnauthorized: true }])
  }
  assert.equal(destroy.mock.callCount(), 2)
})

test('relay check separates OS DNS, TCP and certificate errors and bounds hung sockets', async t => {
  const destroy = t.mock.fn()
  let socket: EventEmitter
  t.mock.method(tls, 'connect', () => socket = Object.assign(new EventEmitter(), { authorized: false, destroy }))
  const dns = checkRelayDns(origin, t.signal)
  socket!.emit('lookup', new Error('private lookup detail'))
  socket!.emit('error', new Error('private DNS detail'))
  assert.equal(await dns, 'dns')
  const tcp = checkRelayDns(origin, t.signal)
  socket!.emit('lookup', null, '2001:db8::1')
  socket!.emit('error', new Error('private network detail'))
  assert.equal(await tcp, 'tcp')
  const handshake = checkRelayDns(origin, t.signal)
  socket!.emit('connect')
  socket!.emit('error', new Error('private TLS detail'))
  assert.equal(await handshake, 'tls')
  const invalid = checkRelayDns(origin, t.signal)
  socket!.emit('secureConnect')
  assert.equal(await invalid, 'tls')
  const timeout = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  const hung = checkRelayDns(origin, t.signal)
  socket!.emit('lookup', null, '192.0.2.1')
  timeout.abort()
  assert.equal(await hung, 'tcp')
  assert.equal(destroy.mock.callCount(), 5)
})
