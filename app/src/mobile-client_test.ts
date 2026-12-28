import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { createMobileFetch, createMobileSession, isMobileBusinessPath, mobileBootTarget, parseMobileCredentials, validateMainOrigin, type CredentialStore, type MobileCredentials } from './mobile-client.ts'
import { mobileResourcePath, validateResourceTicket, vMobileMedia } from './mobile-resources.ts'
import { createMobileClientContext } from './installation-context.ts'
import { navigationFor } from './navigation-policy.ts'
import { createLiveClient } from './live-client.ts'

const expiresAt = () => new Date(Date.now() + 60 * 60_000).toISOString()
const credential = (): MobileCredentials => ({ version: 1, origin: 'https://main.example', accessToken: 'synthetic-opaque-access-token', expiresAt: expiresAt() })
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
function storage(initial: string | null = null) {
  let value = initial
  const writes: Array<string | null> = []
  const store: CredentialStore = {
    async get() { return { value } },
    async set(next) { value = next.value; writes.push(value) },
    async remove() { value = null; writes.push(null) },
  }
  return { store, writes, get: () => value }
}
const response = () => Response.json({ version: 1, authenticated: true, expiresAt: expiresAt() })

test('Main endpoint accepts only a canonical HTTPS origin', () => {
  assert.equal(validateMainOrigin(' https://MAIN.example:443/ '), 'https://main.example')
  assert.equal(validateMainOrigin('https://[::1]:444'), 'https://[::1]:444')
  for (const value of ['http://main.example', 'https://u:p@main.example', 'https://main.example/api', 'https://main.example?x=1',
    'https://main.example#x', 'https://main.example?', 'https://main.example#', 'https://main.example\\evil', '//main.example', 'file:///main', 'https:main.example']) {
    assert.throws(() => validateMainOrigin(value), undefined, value)
  }
})

test('mobile gating and policy cannot become desktop, browser admin, or execution Child', async () => {
  assert.equal(mobileBootTarget('mobile', true), 'native')
  assert.equal(mobileBootTarget('mobile', false), 'unavailable')
  assert.equal(mobileBootTarget('production', true), 'standard')
  const context = createMobileClientContext('https://main.example')
  assert.equal(context.mode, 'client')
  assert.equal('uiScopes' in context, false)
  assert.deepEqual(navigationFor(context).map(item => item.name), ['chat', 'usage', 'settings'])
  const main = await readFile(new URL('./main.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(main, /registerBrowserPwa/)
  assert.match(main, /if \(import\.meta\.env\.MODE === 'mobile'\)[\s\S]*?await import\('\.\/mobile-bootstrap\.ts'\)[\s\S]*?else if \(desktopApi\)/)
  const bootstrap = await readFile(new URL('./mobile-bootstrap.ts', import.meta.url), 'utf8')
  assert.match(bootstrap, /Capacitor\.isNativePlatform\(\)/)
  assert.doesNotMatch(bootstrap, /CapacitorHttp|createBrowserSession|localStorage|sessionStorage/)
})

test('saved credentials are versioned, origin-bound, and reject expired or malformed values', () => {
  const saved = credential()
  assert.deepEqual(parseMobileCredentials(JSON.stringify(saved)), saved)
  for (const value of [
    { ...credential(), version: 2 }, { ...credential(), origin: 'http://main.example' },
    { ...credential(), accessToken: 'x\r\nbad' }, { ...credential(), expiresAt: 'invalid' },
    { ...credential(), expiresAt: new Date(0).toISOString() },
  ]) assert.throws(() => parseMobileCredentials(JSON.stringify(value)))
})

test('fetch adapter preserves Request/init bodies headers and signals; redirects and cookies are disabled', async () => {
  const calls: Request[] = []
  const lifetime = new AbortController()
  const caller = new AbortController()
  const request = createMobileFetch({
    fetch: async input => { calls.push(input as Request); return response() },
    credentials: credential, webviewOrigin: 'https://localhost', signal: () => lifetime.signal,
    unauthorized() { assert.fail('unexpected auth loss') },
  })
  await request(new Request('https://localhost/projects/a/api/chat', {
    method: 'POST', body: JSON.stringify({ text: 'hello' }), headers: { 'x-fixture': 'kept' }, signal: caller.signal,
  }))
  assert.equal(calls[0].url, 'https://main.example/projects/a/api/chat')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers.get('x-fixture'), 'kept')
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${credential().accessToken}`)
  assert.equal(await calls[0].text(), '{"text":"hello"}')
  assert.equal(calls[0].credentials, 'omit')
  assert.equal(calls[0].redirect, 'error')
  caller.abort()
  assert.equal(calls[0].signal.aborted, true)
  await request('/api/live/ws', { method: 'POST' })
  lifetime.abort()
  assert.equal(calls[1].signal.aborted, true)
})

test('external URLs never inherit Main bearer; forbidden paths fail before network access', async () => {
  const calls: Request[] = []
  const request = createMobileFetch({
    fetch: async input => { calls.push(input as Request); return response() },
    credentials: credential, webviewOrigin: 'https://localhost', signal: () => new AbortController().signal, unauthorized() {},
  })
  await request('https://external.example/tool', { headers: { authorization: `Bearer ${credential().accessToken}` } })
  assert.equal(calls[0].headers.has('authorization'), false)
  assert.equal(calls[0].credentials, 'omit')
  assert.equal(calls[0].redirect, 'error')
  for (const path of ['/local/v1/nodes', '/cluster/v1', '/pair/v1/offers', '/nodes/v1/network', '/projects/a/local/v1', '/api/nodes', '/mobile/v1/pair']) {
    assert.equal(isMobileBusinessPath(path), false)
    await assert.rejects(request(`https://main.example${path}`), /not available/)
  }
  assert.equal(calls.length, 1)
})

test('diagnostic queries and inventory are read-only; device mutation routes remain unavailable', () => {
  for (const path of ['/v1/query/logs', '/projects/a/v1/query/spans', '/host/v1/query/session-spans', '/nodes/v1']) {
    assert.equal(isMobileBusinessPath(path, 'GET'), true, path)
    assert.equal(isMobileBusinessPath(path, 'POST'), false, path)
    assert.equal(isMobileBusinessPath(path, 'DELETE'), false, path)
  }
  for (const path of ['/nodes/v1/pending', '/nodes/v1/network', '/host/v1/admin', '/projects/a/nodes/v1']) {
    assert.equal(isMobileBusinessPath(path, 'GET'), false, path)
  }
})

test('401 unmount signal fires and no disconnected request falls back to local webview', async () => {
  let lost = 0
  const options = {
    fetch: async () => new Response(null, { status: 401 }),
    credentials: () => credential() as MobileCredentials | undefined,
    webviewOrigin: 'capacitor://localhost', signal: () => new AbortController().signal, unauthorized() { lost++ },
  }
  await createMobileFetch(options)('https://main.example/api/projects')
  assert.equal(lost, 1)
  options.credentials = () => undefined
  await assert.rejects(createMobileFetch(options)('/api/projects'), /Connect/)
})

test('pairing uses native secure storage only; background aborts, resume revalidates, and auth loss clears', async t => {
  const saved = storage()
  let denied = false
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const session = createMobileSession(saved.store, async (input, init) => {
    calls.push({ url: String(input), init })
    if (String(input).endsWith('/pair')) return Response.json(credential())
    return denied ? new Response(null, { status: 401 }) : response()
  })
  t.after(() => session.dispose())
  await session.load()
  assert.equal(session.view.value, 'pairing')
  await session.pair('https://main.example', 'abcdef-abcdef-abcdef-abcdef')
  assert.equal(session.view.value, 'connected')
  assert.equal(saved.writes.length, 1)
  assert.deepEqual(Object.keys(JSON.parse(saved.get()!)).sort(), ['accessToken', 'expiresAt', 'origin', 'version'])
  assert.equal(new Headers(calls[0].init?.headers).has('authorization'), false)
  const signal = session.signal()
  session.setActive(false)
  assert.equal(signal.aborted, true)
  assert.equal(session.view.value, 'paused')
  session.setActive(true)
  await flush()
  assert.equal(session.view.value, 'connected')
  assert.equal(calls.at(-1)?.url, 'https://main.example/mobile/v1/session')
  denied = true
  await session.refresh()
  assert.equal(session.view.value, 'pairing')
  assert.equal(saved.get(), null)
  assert.match(session.error.value, /expired|revoked/)
})

test('secure store read/write/remove errors remain actionable; no browser persistence fallback', async t => {
  const readFailure = createMobileSession({
    async get() { throw new Error('unavailable') }, async set() {}, async remove() {},
  }, async () => response())
  t.after(() => readFailure.dispose())
  await readFailure.load()
  assert.equal(readFailure.view.value, 'error')
  assert.match(readFailure.error.value, /secure storage/)
  const writeFailure = createMobileSession({
    async get() { return { value: null } }, async set() { throw new Error('unavailable') }, async remove() { throw new Error('locked') },
  }, async () => Response.json(credential()))
  t.after(() => writeFailure.dispose())
  await writeFailure.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  assert.equal(writeFailure.view.value, 'pairing')
  assert.equal(writeFailure.credentials(), undefined)
  assert.match(writeFailure.error.value, /secure storage/)
  await writeFailure.disconnect()
  assert.equal(writeFailure.view.value, 'error')
  assert.match(writeFailure.error.value, /clear credentials/)
})

test('network and malformed protocol failures never mount an authenticated app', async t => {
  for (const request of [
    async () => { throw new TypeError('network') },
    async () => Response.json({ version: 7, accessToken: 'synthetic-opaque-access-token', expiresAt: expiresAt() }),
  ]) {
    const saved = storage()
    const session = createMobileSession(saved.store, request)
    t.after(() => session.dispose())
    await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
    assert.equal(session.view.value, 'pairing')
    assert.ok(session.error.value)
    assert.equal(saved.get(), null)
  }
})

test('resource tickets cover exact media/raw/artifact files, not arbitrary URLs or API calls', () => {
  const origin = 'https://main.example'
  for (const path of ['/projects/p/api/media?path=x', '/api/sessions/web%3Ax/raw?path=x', '/api/folders/f/raw?path=x', '/projects/p/api/io/runs/r/artifacts/a']) {
    assert.equal(mobileResourcePath(origin + path, origin), path)
    const data = { version: 1, url: origin + path + (path.includes('?') ? '&' : '?') + 'ticket=short-lived', expiresAt: new Date(Date.now() + 60_000).toISOString() }
    assert.equal(validateResourceTicket(data, path, origin).url, data.url)
    assert.throws(() => validateResourceTicket({ ...data, url: data.url.replace(origin, 'https://evil.example') }, path, origin))
    assert.throws(() => validateResourceTicket({ ...data, url: origin + '/api/media?ticket=wrong' }, path, origin))
  }
  assert.equal(mobileResourcePath('/api/sessions/s/static/docs/image.png', origin), '/api/sessions/s/raw?path=docs%2Fimage.png')
  assert.equal(mobileResourcePath('/api/sessions/s/static/docs/%broken.png', origin), null)
  for (const path of ['/api/chat', '/cluster/v1', 'https://evil.example/api/media', '/api/sessions/s/raw/extra']) assert.equal(mobileResourcePath(path, origin), null)
})

test('renewed media tickets preserve playback position and clean metadata listeners on unmount', () => {
  let listener: (() => void) | undefined
  let played = 0
  const element = {
    currentTime: 42, paused: false, ended: false,
    play() { played++; return Promise.resolve() },
    addEventListener(_name: string, callback: () => void) { listener = callback },
    removeEventListener() { listener = undefined },
  } as unknown as HTMLMediaElement
  const hook = vMobileMedia.beforeUpdate as Function
  hook(element, { value: 'same-file', oldValue: 'same-file' }, { props: { src: '?ticket=new' } }, { props: { src: '?ticket=old' } })
  assert.ok(listener)
  element.currentTime = 0
  listener()
  assert.equal(element.currentTime, 42)
  assert.equal(played, 1)
  assert.equal(listener, undefined)
  hook(element, { value: 'same-file', oldValue: 'same-file' }, { props: { src: '?ticket=next' } }, { props: { src: '?ticket=new' } })
  ;(vMobileMedia.beforeUnmount as Function)(element)
  assert.equal(listener, undefined)
})

test('only bodyless Main host ticket POSTs are authorized; late 401 cannot revoke a resumed lifetime', async () => {
  let calls = 0
  const pending = Promise.withResolvers<Response>()
  let lifetime = new AbortController()
  const request = createMobileFetch({
    fetch: async () => { calls++; return pending.promise },
    credentials: credential, webviewOrigin: 'capacitor://localhost', signal: () => lifetime.signal,
    unauthorized() { assert.fail('stale auth loss') },
  })
  const url = 'https://main.example/api/live/ws'
  await assert.rejects(request(url))
  await assert.rejects(request(url, { method: 'POST', body: '{}' }))
  for (const path of ['/api/live', '/projects/default/api/live/ws', '/api/live/ws?scope=all',
    'https://main.example:8443/api/live/ws', 'https://external.example/api/live/ws']) {
    await assert.rejects(request(path, { method: 'POST' }))
  }
  assert.equal(calls, 0)
  const old = request(url, { method: 'POST' })
  assert.equal(calls, 1)
  lifetime.abort()
  lifetime = new AbortController()
  pending.resolve(new Response(null, { status: 401 }))
  await assert.rejects(old, { name: 'AbortError' })
})

for (const outcome of ['legacy', 'revoked', 'offline', 'late', 404, 405] as const) {
  test(`live ticket rejection preserves pairing unless GET session confirms revocation: ${outcome}`, async t => {
    const grant = { ...credential(), version: 2, expiresAt: null }
    const saved = storage(JSON.stringify(grant))
    const checks: Request[] = []
    const pending = Promise.withResolvers<Response>()
    const session = createMobileSession(saved.store, async (url, init) => {
      checks.push(new Request(url, init))
      if (checks.length === 2) {
        if (outcome === 'revoked') return new Response(null, { status: 401 })
        if (outcome === 'offline') throw new TypeError('verification offline')
        if (outcome === 'late') return pending.promise
      }
      return Response.json({ version: 2, authenticated: true, expiresAt: null })
    })
    t.after(() => session.dispose())
    await session.load()
    const request = createMobileFetch({
      fetch: async () => new Response(null, { status: typeof outcome === 'number' ? outcome : 401 }),
      credentials: session.credentials, webviewOrigin: 'https://localhost', signal: session.signal,
      unauthorized: session.unauthorized,
    })
    const result = request('/api/live/ws', { method: 'POST' })
    if (outcome === 'late') {
      await flush()
      assert.equal(session.view.value, 'loading')
      session.setActive(false)
      assert.equal(checks[1].signal.aborted, true)
      session.setActive(true)
      await flush()
      pending.resolve(new Response(null, { status: 401 }))
    }
    await result
    assert.equal(checks.length, typeof outcome === 'number' ? 1 : outcome === 'late' ? 3 : 2)
    for (const check of checks) {
      assert.equal(check.url, grant.origin + '/mobile/v1/session')
      assert.equal(check.method, 'GET')
      assert.equal(check.headers.get('authorization'), `Bearer ${grant.accessToken}`)
    }
    if (outcome === 'revoked') {
      assert.equal(session.view.value, 'pairing')
      assert.equal(saved.get(), null)
      return
    }
    assert.deepEqual(JSON.parse(saved.get()!), grant)
    assert.equal(saved.writes.includes(null), false)
    if (outcome === 'late') {
      assert.equal(session.view.value, 'connected')
      assert.equal(session.signal().aborted, false)
    } else {
      assert.equal(session.view.value, 'error')
      assert.equal(session.signal().aborted, true)
      assert.match(session.error.value, outcome === 'offline' ? /Could not verify/ : /Check that Main supports/)
    }
  })
}

test('live retry reauthorizes, clears cursor and reconstructs subscriber history; disposal stops reconnects', async t => {
  const calls: Request[] = []
  const sockets: Socket[] = []
  const resets: string[] = []
  const protocol = 'shadow.live.v1'
  const proofs: string[] = []
  const lifetime = new AbortController()
  const original = globalThis.fetch
  globalThis.fetch = createMobileFetch({
    fetch: async input => {
      calls.push(input as Request)
      const proof = `ticket.${crypto.randomUUID()}`
      proofs.push(proof)
      return Response.json({ protocol, proof })
    },
    credentials: credential, webviewOrigin: 'https://localhost', signal: () => lifetime.signal,
    unauthorized() { assert.fail('unexpected auth loss') },
  })
  t.after(() => { globalThis.fetch = original })
  class Socket extends EventTarget {
    closed = false
    sent: string[] = []
    send(text: string) { this.sent.push(text) }
    close() { this.closed = true }
    acknowledge() {
      this.dispatchEvent(new Event('open'))
      const { id, subscriptions } = JSON.parse(this.sent[0])
      assert.equal('cursor' in subscriptions[0], false)
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'subscribed', id,
        cursor: '00000000-0000-4000-8000-000000000000:1', added: subscriptions, removed: [], rejected: [] }) }))
    }
  }
  const handshakes: Array<[string, string[]]> = []
  const client = createLiveClient('https://main.example/projects/default/', {
    socket(url, protocols) {
      handshakes.push([url, protocols])
      const socket = new Socket()
      sockets.push(socket)
      return socket
    },
  })
  t.after(() => client.dispose())
  const subscription = client.subscribe({ kind: 'chat', projectId: 'default', sessionId: 'web:chat' }, { event() {}, reset: reason => resets.push(reason) })
  await new Promise(resolve => setTimeout(resolve, 10))
  sockets[0].acknowledge()
  assert.deepEqual(resets, ['subscription'])
  client.retry()
  assert.equal(sockets[0].closed, true)
  await new Promise(resolve => setTimeout(resolve, 10))
  sockets[1].acknowledge()
  assert.deepEqual(resets, ['subscription', 'subscription'])
  assert.equal(calls.length, 2)
  for (const request of calls) {
    assert.equal(request.url, 'https://main.example/api/live/ws')
    assert.equal(request.method, 'POST')
    assert.equal(request.body, null)
    assert.equal(request.headers.get('authorization'), `Bearer ${credential().accessToken}`)
    assert.equal(request.cache, 'no-store')
  }
  assert.deepEqual(handshakes, proofs.map(proof => ['wss://main.example/api/live/ws', [protocol, proof]]))
  subscription.close()
  client.dispose()
  assert.equal(sockets[1].closed, true)
  sockets[1].dispatchEvent(new Event('close'))
  client.retry()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(sockets.length, 2)
})

test('LAN HTTP requires explicit per-origin opt-in and a numeric private host', async () => {
  for (const host of ['10.0.2.2', '192.168.1.2', '172.16.1.2', '127.0.0.1', '[::1]', '[fd12::1]']) {
    const origin = `http://${host}:3125`
    assert.throws(() => validateMainOrigin(origin))
    assert.equal(validateMainOrigin(origin, true), origin)
    const saved = { ...credential(), origin, allowLanHttp: true }
    assert.equal(parseMobileCredentials(JSON.stringify(saved)).allowLanHttp, true)
    assert.throws(() => parseMobileCredentials(JSON.stringify({ ...saved, allowLanHttp: false })))
  }
  for (const host of ['example.com', 'localhost', '8.8.8.8', '172.32.0.1', '169.254.1.2', '[fe80::1]']) {
    assert.throws(() => validateMainOrigin(`http://${host}:3125`, true))
  }
})

test('LAN HTTP forwards JSON and multipart bodies without streaming Request construction', async () => {
  const calls: Request[] = []
  const c = { ...credential(), origin: 'http://192.168.1.4:3125', allowLanHttp: true }
  const request = createMobileFetch({
    fetch: async input => { calls.push(input as Request); return new Response('{}') },
    credentials: () => c, webviewOrigin: 'https://localhost', signal: () => new AbortController().signal, unauthorized() {},
  })
  await request('/api/chat/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'synthetic' }) })
  assert.deepEqual(await calls[0].json(), { content: 'synthetic' })
  const form = new FormData(); form.set('file', new Blob(['synthetic']), 'fixture.txt')
  await request('/api/chat/upload', { method: 'POST', body: form })
  const forwarded = await calls[1].formData()
  assert.equal(await (forwarded.get('file') as Blob).text(), 'synthetic')
  const source = await readFile(new URL('./mobile-client.ts', import.meta.url), 'utf8')
  assert.match(source, /const body = request.body \? await request.blob\(\) : undefined/)
  assert.doesNotMatch(source, /new Request\(target, new Request/)
})


test('permanent v2 credentials are explicit; malformed permanent and expired legacy grants fail closed', () => {
  const permanent: MobileCredentials = { ...credential(), version: 2, expiresAt: null }
  assert.deepEqual(parseMobileCredentials(JSON.stringify(permanent)), permanent)
  for (const invalid of [
    { ...permanent, expiresAt: undefined }, { ...permanent, expiresAt: expiresAt() },
    { ...permanent, version: 1 }, { ...permanent, version: 3 },
    { ...credential(), expiresAt: new Date(0).toISOString() },
  ]) assert.throws(() => parseMobileCredentials(JSON.stringify(invalid)))
})

test('v2 pairing remains connected beyond twelve hours and authenticates after app reload', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const saved = storage()
  const grant = { ...credential(), version: 2, expiresAt: null }
  const session = createMobileSession(saved.store, async input => String(input).endsWith('/pair')
    ? Response.json(grant) : Response.json({ version: 2, authenticated: true, expiresAt: null }))
  t.after(() => session.dispose())
  await session.load()
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  assert.equal(session.view.value, 'connected')
  t.mock.timers.tick(13 * 60 * 60_000)
  await flush()
  assert.equal(session.view.value, 'connected')
  assert.equal(session.signal().aborted, false)
  let requests = 0
  const request = createMobileFetch({
    fetch: async () => { requests++; return response() }, credentials: session.credentials,
    webviewOrigin: 'https://localhost', signal: session.signal,
    unauthorized() { assert.fail('permanent credentials must not expire locally') },
  })
  await request('/api/projects')
  assert.equal(requests, 1)
  const restored = createMobileSession(saved.store, async () => Response.json({ version: 2, authenticated: true, expiresAt: null }))
  t.after(() => restored.dispose())
  await restored.load()
  assert.equal(restored.view.value, 'connected')
  assert.equal(restored.credentials()?.version, 2)
})

test('valid legacy credentials migrate only after authenticated v2 verification', async t => {
  for (const protocol of [
    { version: 2, authenticated: true, expiresAt: null },
    { version: 1, authenticated: true, expiresAt: expiresAt() },
    { version: 2, authenticated: false, expiresAt: null },
    { version: 2, authenticated: true },
    { version: 2, authenticated: true, expiresAt: expiresAt() },
    { version: 1, authenticated: true, expiresAt: new Date(0).toISOString() },
  ]) {
    const legacy = credential()
    const saved = storage(JSON.stringify(legacy))
    const session = createMobileSession(saved.store, async (_input, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${legacy.accessToken}`)
      assert.equal(saved.writes.length, 0)
      return Response.json(protocol)
    })
    t.after(() => session.dispose())
    await session.load()
    const valid = protocol.authenticated && (protocol.version === 1 ? Date.parse(protocol.expiresAt!) > Date.now() : protocol.expiresAt === null)
    assert.equal(session.view.value, valid ? 'connected' : 'error')
    if (valid) {
      const persisted = JSON.parse(saved.get()!)
      assert.equal(persisted.version, protocol.version)
      assert.equal(persisted.accessToken, legacy.accessToken)
      assert.equal(persisted.expiresAt, protocol.expiresAt)
    } else assert.deepEqual(saved.writes, [])
  }
})

test('expired legacy credentials cannot request permanent authorization', async t => {
  const saved = storage(JSON.stringify({ ...credential(), expiresAt: new Date(0).toISOString() }))
  const session = createMobileSession(saved.store, async () => { assert.fail('expired grant must not reach network') })
  t.after(() => session.dispose())
  await session.load()
  assert.equal(session.view.value, 'pairing')
  assert.equal(saved.get(), null)
})

test('permanent credentials still clear on 401 and disconnect revokes the bearer', async t => {
  const permanent = { ...credential(), version: 2, expiresAt: null }
  for (const revoke of [false, true]) {
    const saved = storage(JSON.stringify(permanent))
    const methods: string[] = []
    const session = createMobileSession(saved.store, async (_input, init) => {
      methods.push(init?.method ?? 'GET')
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      return methods.length > 1 ? new Response(null, { status: 401 })
        : Response.json({ version: 2, authenticated: true, expiresAt: null })
    })
    t.after(() => session.dispose())
    await session.load()
    assert.equal(session.view.value, 'connected')
    if (revoke) await session.disconnect()
    else await session.refresh()
    assert.equal(saved.get(), null)
    assert.equal(session.credentials(), undefined)
    assert.equal(session.signal().aborted, true)
    if (revoke) assert.ok(methods.includes('DELETE'))
  }
})

for (const result of ['ok', 'denied', 'wrong-file', 'offline'] as const) {
  test(`scoped download uses no bearer and retries at most once on 401: ${result}`, async () => {
    const calls: Request[] = []
    const path = '/projects/default/api/media?path=image+1.png&download=1'
    let renewals = 0
    const request = createMobileFetch({
      credentials: credential, signal: () => new AbortController().signal, webviewOrigin: 'https://localhost',
      unauthorized() { assert.fail('a resource cannot revoke a pairing') },
      fetch: async input => {
        calls.push(input as Request)
        return new Response(null, { status: calls.length === 2 && result === 'ok' ? 200 : 401 })
      },
      async resourceTicket(resource) {
        renewals++
        assert.equal(resource, path)
        if (result === 'offline') throw new TypeError('network')
        return { version: 1, url: credential().origin + (result === 'wrong-file' ? '/api/media?path=other' : path) + '&ticket=new',
          expiresAt: new Date(Date.now() + 50_000).toISOString() }
      },
    })
    const url = credential().origin + path + '&ticket=old'
    const response = await request(url, { headers: { authorization: 'Bearer placeholder', range: 'bytes=10-' } })
    assert.equal(response.status, result === 'ok' ? 200 : 401)
    assert.equal(renewals, 1)
    assert.equal(calls.length, result === 'offline' || result === 'wrong-file' ? 1 : 2)
    for (const [i, call] of calls.entries()) {
      assert.equal(call.url, i ? url.replace('ticket=old', 'ticket=new') : url)
      assert.equal(call.headers.has('authorization'), false)
      assert.equal(call.headers.get('range'), 'bytes=10-')
      assert.equal(call.credentials, 'omit')
      assert.equal(call.redirect, 'error')
    }
    await assert.rejects(request(url, { method: 'POST' }))
    await assert.rejects(request(url + '&ticket=duplicate'))
    await assert.rejects(request('/api/projects?ticket=invalid'))
    assert.equal(renewals, 1)
  })
}

for (const outcome of ['valid', 'revoked', 'offline', 'stale'] as const) {
  test(`business and ticket issuer 401s share one session check: ${outcome}`, async t => {
    const grant = { ...credential(), version: 2, expiresAt: null }
    const saved = storage(JSON.stringify(grant))
    const pending = Promise.withResolvers<Response>()
    let verifications = 0
    const session = createMobileSession(saved.store, async (url, init) => {
      if (String(url).endsWith('/resource-ticket')) return new Response(null, { status: 401 })
      assert.equal(String(url), grant.origin + '/mobile/v1/session')
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${grant.accessToken}`)
      if (++verifications === 2) return pending.promise
      return Response.json({ ...grant, authenticated: true })
    })
    t.after(() => session.dispose())
    await session.load()
    const lifetime = session.signal()
    const request = createMobileFetch({
      credentials: session.credentials, signal: session.signal, webviewOrigin: 'https://localhost',
      unauthorized: session.unauthorized, fetch: async () => new Response(null, { status: 401 }),
    })
    const denied = request('/api/projects')
    const mint = assert.rejects(session.resourceTicket('/api/media?path=x', lifetime))
    await flush()
    assert.equal(verifications, 2)
    assert.equal(saved.writes.includes(null), false)
    if (outcome === 'stale') { session.setActive(false); session.setActive(true); await flush() }
    if (outcome === 'offline') pending.reject(new TypeError('Network'))
    else pending.resolve(new Response(null, { status: outcome === 'valid' ? 200 : 401 }))
    await Promise.all([denied, mint])
    assert.equal(session.view.value, outcome === 'revoked' ? 'pairing' : 'connected')
    assert.equal(saved.get() === null, outcome === 'revoked')
    if (outcome === 'valid' || outcome === 'offline') assert.equal(session.signal(), lifetime)
  })
}
