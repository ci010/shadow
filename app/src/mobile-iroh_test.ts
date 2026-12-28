import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createMobileFetch, createMobileSession, type CredentialStore } from './mobile-client.ts'
import { type ShadowIroh, type IrohPairing } from './mobile-iroh.ts'
import { formatPhonePairing, parsePhonePairing } from './mobile-pairing.ts'
import { validateResourceTicket } from './mobile-resources.ts'

const target = { kind: 'iroh' as const, endpointId: 'a'.repeat(64), addresses: ['192.168.1.2:4321'] }
const peerId = 'b'.repeat(64)
const grant = { version: 2, accessToken: 'synthetic-opaque-token', expiresAt: null }
const code = 'abcd-abcd-abcd-abcd-abcd-abcd'
const origin = 'http://127.0.0.1:43211'
const invite: IrohPairing = { version: 2, target, code, expiresAt: new Date(Date.now() + 300_000).toISOString() }
function storage(value: string | null = null): CredentialStore {
  return { async get() { return { value } }, async set(options) { value = options.value }, async remove() { value = null } }
}
function plugin(options: Partial<ShadowIroh> = {}): ShadowIroh {
  return { async open() { return { origin, peerId } }, async update() {}, async close() {}, async status() { return { path: 'direct' } }, ...options }
}

test('encrypted phone clipboard accepts space or newline and rejects secrets, foreign targets and expired codes without echo', () => {
  const alt = { ...invite, target: { ...target, relayUrl: 'https://relay.example:9443' } }
  assert.deepEqual(parsePhonePairing(formatPhonePairing(alt)), alt)
  const text = formatPhonePairing(invite)
  assert.equal(text, `Shadow-Phone/2\n${JSON.stringify(invite)}`)
  assert.deepEqual(parsePhonePairing(text), invite)
  assert.deepEqual(parsePhonePairing(text.replace('\n', ' '), true), invite)
  for (const invalid of [{ ...invite, expiresAt: new Date(0).toISOString() }, { ...invite, url: origin }, { ...invite, code: 'secret' },
    ...[{ addresses: ['8.8.8.8:123'] }, { endpointId: 'secret' }, { addresses: [] }, { relayUrl: 'https://secret@relay.example' },
      { relayUrl: 'https://[2001:db8::1]:9443' }, { relayUrl: 'https://relay.example:8443' }, { relayUrl: 'https://relay.example:9444' },
      { relayUrl: 'https://relay.example:9443/path' }, { relayUrl: 'https://relay.iroh.network:9443' },
      { relayUrl: 'https://relay.iroh.network' }, { admissionTicket: 'secret' }].map(extra => ({ ...invite, target: { ...target, ...extra } }))]) {
    assert.throws(() => parsePhonePairing(`Shadow-Phone/2 ${JSON.stringify(invalid)}`, true), e => !String(e).includes(code) && !String(e).includes('secret'))
  }
})

test('encrypted route refresh is authenticated, pinned, foreground only, and reopens with a new native port on resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = storage()
  const opens: boolean[] = []
  const updates: unknown[] = []
  const calls: Request[] = []
  let closed = false
  const second = 'http://127.0.0.1:54321'
  const relay = { ...target, relayUrl: 'https://relay.example' }
  let next = { ...target, endpointId: peerId }
  const session = createMobileSession(store, async (input, init) => {
    const request = new Request(input, init)
    calls.push(request)
    if (request.url.endsWith('/pair')) return Response.json(grant)
    if (request.url.endsWith('/target')) return Response.json(next)
    return Response.json({ version: 2, authenticated: true, expiresAt: null })
  }, plugin({
    async open({ create }) { opens.push(create); return { peerId, origin: create ? origin : second } },
    async update({ target }) { updates.push(target) }, async close() { closed = true },
  }))
  t.after(() => session.dispose())
  await session.pair(target, code, true)
  assert.equal(session.view.value, 'connected')
  assert.equal(session.path.value, 'direct')
  assert.equal(calls[0]!.url, origin + '/mobile/v1/pair')
  assert.deepEqual(await calls[0]!.json(), { code })
  assert.deepEqual(JSON.parse((await store.get()).value!), { ...grant, target, peerId })
  assert.deepEqual(updates, [])
  next = relay
  t.mock.timers.tick(20_000)
  await setImmediate()
  assert.deepEqual(updates, [relay])
  assert.deepEqual(JSON.parse((await store.get()).value!), { ...grant, target: relay, peerId })
  session.setActive(false)
  t.mock.timers.tick(60_000)
  await setImmediate()
  assert.equal(calls.length, 3)
  session.setActive(true)
  await setImmediate()
  assert.deepEqual(opens, [true, false])
  assert.deepEqual(calls.slice(3).map(c => c.url), [second + '/mobile/v1/session', second + '/mobile/v1/iroh/target'])
  assert.equal(session.view.value, 'connected')
  const scope = session.credentials()?.appOrigin
  assert.ok(scope?.endsWith('.shadow-phone.invalid') && !scope.includes(target.endpointId))
  const adapter = createMobileFetch({ credentials: session.credentials, webviewOrigin: 'https://localhost', signal: session.signal,
    unauthorized: session.unauthorized, fetch: async input => { calls.push(new Request(input)); return Response.json({}) } })
  await adapter(scope + '/api/projects')
  assert.equal(calls.at(-1)?.url, second + '/api/projects')
  await assert.rejects(adapter(scope + '/nodes/v1/mobile/settings'))
  await session.disconnect()
  assert.equal(calls.at(-1)?.method, 'DELETE')
  assert.ok(calls.slice(1).every(c => c.headers.get('authorization') === 'Bearer ' + grant.accessToken && c.redirect === 'error' && c.credentials === 'omit'))
  assert.equal((await store.get()).value, null)
  assert.ok(closed)
})

test('no fallback or bearer to a stored port, unexpected native origin, replaced phone identity, or missing plugin', async () => {
  for (const bridge of [undefined, plugin({ async open() { return { origin, peerId: target.endpointId } } }),
    plugin({ async open() { return { origin: 'http://192.168.1.2:1234', peerId } } }), plugin({ async open() { throw new Error(code) } })]) {
    const store = storage(JSON.stringify({ ...grant, target, peerId, origin, allowLanHttp: true }))
    let requests = 0
    const session = createMobileSession(store, async () => { requests++; throw new Error() }, bridge)
    await session.load()
    assert.equal(session.view.value, 'error')
    assert.ok(!session.error.value.includes(code))
    await session.disconnect()
    assert.equal(session.view.value, 'pairing')
    assert.equal((await store.get()).value, null)
    assert.equal(requests, 0)
    session.dispose()
  }
})

for (const revoked of [false, true]) test(`a denied encrypted route clears the grant only on confirmed revocation: ${revoked}`, async t => {
  const store = storage(JSON.stringify({ ...grant, target, peerId }))
  let closed = false, checks = 0
  const session = createMobileSession(store, async input => String(input).endsWith('/target') || (++checks > 1 && revoked)
    ? new Response(null, { status: 401 }) : Response.json({ ...grant, authenticated: true }), plugin({ async close() { closed = true } }))
  t.after(() => session.dispose())
  await session.load()
  assert.equal(checks, 2)
  assert.equal(session.view.value, revoked ? 'pairing' : 'connected')
  assert.equal((await store.get()).value === null, revoked)
  assert.equal(closed, revoked)
})

test('encrypted resource tickets are only exact root-relative paths at the current loopback origin', () => {
  const path = '/api/media?file=test'
  const ticket = { version: 1, url: path + '&ticket=synthetic', expiresAt: new Date(Date.now() + 30_000).toISOString() }
  assert.equal(validateResourceTicket(ticket, path, origin, true).url, origin + ticket.url)
  assert.throws(() => validateResourceTicket(ticket, path, origin))
  for (const url of [origin + ticket.url, '//example.org' + ticket.url, '/\\example.org' + ticket.url, '/api/media?ticket=synthetic']) {
    assert.throws(() => validateResourceTicket({ ...ticket, url }, path, origin, true))
  }
})

const savedGrant = () => storage(JSON.stringify({ ...grant, target, peerId }))
const authenticated = () => Response.json({ version: 2, authenticated: true, expiresAt: null })

test('warm chat requires a fresh session but never waits for route refresh or accepts a stale check', async t => {
  const stale = Promise.withResolvers<Response>(), verified = Promise.withResolvers<Response>()
  const hint = Promise.withResolvers<Response>()
  let checks = 0, requests = 0, routes = 0
  const store = savedGrant()
  const session = createMobileSession(store, async input => {
    if (String(input).endsWith('/target')) return ++routes === 1 ? Response.json(target) : hint.promise
    return [authenticated(), stale.promise, verified.promise, new Response(null, { status: 401 })][checks++]!
  }, plugin())
  t.after(() => session.dispose())
  const business = createMobileFetch({ credentials: session.credentials, webviewOrigin: 'https://localhost', signal: session.signal,
    unauthorized: session.unauthorized, fetch: async () => { requests++; return Response.json({}) } })
  await session.load()
  const prior = session.signal()
  session.setActive(false)
  assert.ok(prior.aborted && session.preserveChat.value)
  await assert.rejects(business('/api/chat/send', { method: 'POST' }))
  session.setActive(true); session.setActive(true)
  await setImmediate()
  assert.equal(checks, 2)
  session.setActive(false); session.setActive(true)
  await setImmediate()
  stale.resolve(new Response(null, { status: 401 }))
  await setImmediate()
  assert.equal(session.view.value, 'loading')
  assert.ok(session.signal().aborted && session.preserveChat.value)
  await assert.rejects(business('/api/chat/send', { method: 'POST' }))
  verified.resolve(authenticated())
  await setImmediate()
  assert.equal(session.view.value, 'connected')
  assert.equal(routes, 2)
  assert.equal(requests, 0)
  assert.ok(!session.signal().aborted && (await store.get()).value)
  session.setActive(false); session.setActive(true)
  await setImmediate()
  hint.resolve(Response.json({ ...target, addresses: ['192.168.1.3:4001'] }))
  await setImmediate()
  assert.equal(session.view.value, 'pairing')
  assert.equal(session.preserveChat.value, false)
  assert.equal((await store.get()).value, null)
  assert.equal(requests, 0)
})

test('warm verification distinguishes a broken response stream from a malformed session body', async t => {
  let checks = 0
  const session = createMobileSession(savedGrant(), async input => {
    if (String(input).endsWith('/target')) return Response.json(target)
    if (++checks === 2) return new Response(new ReadableStream({ start(c) { c.error(new TypeError('lost network')) } }))
    if (checks === 4) return new Response('{')
    return authenticated()
  }, plugin())
  t.after(() => session.dispose())
  await session.load()
  session.setActive(false); session.setActive(true)
  await setImmediate()
  assert.equal(session.view.value, 'error')
  assert.ok(session.preserveChat.value && session.signal().aborted)
  session.online()
  await setImmediate()
  assert.equal(session.view.value, 'connected')
  session.setActive(false); session.setActive(true)
  await setImmediate()
  session.online()
  await setImmediate()
  assert.equal(checks, 4)
  assert.equal(session.view.value, 'error')
  assert.equal(session.preserveChat.value, false)
})

test('cold start retries only encrypted session checks with capped backoff; online consumes one attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  let offline = true
  const session = createMobileSession(savedGrant(), async (input, init) => {
    const url = String(input)
    calls.push((init?.method ?? 'GET') + ' ' + url)
    if (offline) {
      if (calls.length === 1) throw new TypeError('offline')
      return new Response(null, { status: 503 })
    }
    return url.endsWith('/target') ? Response.json(target) : authenticated()
  }, plugin())
  t.after(() => session.dispose())
  await session.load()
  assert.equal(session.view.value, 'error')
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const before = calls.length
    t.mock.timers.tick(delay - 1)
    await setImmediate()
    assert.equal(calls.length, before)
    t.mock.timers.tick(1)
    await setImmediate()
    assert.equal(calls.length, before + 1)
  }
  assert.ok(calls.every(c => c === `GET ${origin}/mobile/v1/session`))
  offline = false
  session.online(); session.online()
  await setImmediate()
  assert.equal(session.view.value, 'connected')
  assert.equal(calls.length, 10)
  assert.equal(calls.at(-1), `GET ${origin}/mobile/v1/iroh/target`)
  session.online()
  t.mock.timers.tick(30_000)
  await setImmediate()
  assert.equal(calls.filter(c => c.endsWith('/session')).length, 9)
})

test('encrypted picker resume keeps its logical scope and binds to the new port; no retries in background or after disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let checks = 0
  let port = origin
  let offline = false
  const session = createMobileSession(savedGrant(), async (input, init) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (String(input).endsWith('/target')) return Response.json(target)
    checks++
    if (offline) throw new TypeError('offline')
    return authenticated()
  }, plugin({ async open() { return { peerId, origin: port } } }))
  t.after(() => session.dispose())
  await session.load()
  const scope = session.credentials()?.appOrigin
  const done = session.beginFilePicker()
  session.setActive(false)
  port = 'http://127.0.0.1:49341'
  session.setActive(true)
  assert.equal(session.preserveChat.value, true)
  assert.equal(session.signal().aborted, true)
  await setImmediate()
  done()
  assert.equal(session.credentials()?.appOrigin, scope)
  assert.equal(session.credentials()?.origin, port)
  offline = true
  session.setActive(false); session.setActive(true)
  await setImmediate()
  session.setActive(false); session.online()
  t.mock.timers.tick(60_000)
  await setImmediate()
  assert.equal(checks, 3)
  session.setActive(true)
  await setImmediate()
  assert.equal(checks, 4)
  await session.disconnect()
  session.online(); t.mock.timers.tick(60_000)
  await setImmediate()
  assert.equal(checks, 4)
  assert.equal(session.view.value, 'pairing')
})

test('revocation, denied or malformed grants, storage errors, failed pairing and disposal never cause replay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const mode of ['revoked', 'denied', 'malformed', 'storage', 'pair', 'dispose']) {
    let calls = 0
    const store = savedGrant()
    if (mode === 'storage') store.get = async () => { calls++; throw new TypeError('unavailable') }
    const session = createMobileSession(store, async () => {
      calls++
      if (mode === 'malformed') return Response.json({})
      if (mode === 'pair' || mode === 'dispose') throw new TypeError('offline')
      return new Response(null, { status: mode === 'revoked' ? 401 : 403 })
    }, plugin())
    if (mode === 'pair') await session.pair(target, code)
    else await session.load()
    if (mode === 'dispose') session.dispose()
    session.online(); t.mock.timers.tick(60_000)
    await setImmediate()
    assert.equal(calls, 1, mode)
    session.dispose()
  }
})
