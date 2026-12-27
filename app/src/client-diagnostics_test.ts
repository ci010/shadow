import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createRenderer, ref, watch } from 'vue'
import { clearClientDiagnostics, createRecorder, diagnosticScope, savedReports, saveReport, sendReport } from './client-diagnostics.ts'
import { useClientDiagnostics } from './composables/useClientDiagnostics.ts'
import { createInstallationContextProvider } from './composables/useInstallationContext.ts'
import { createLocalMainAdminContext, createMobileClientContext } from './installation-context.ts'
import { observeHttp, fetchTransportIdentity } from './frontend-network-log.ts'
import { createLiveClientPool, liveTransportKey } from './stores/live.ts'
import { createLiveClient } from './live-client.ts'
import { socketFixture } from './live-socket-test-helper.ts'
import { DIAGNOSTIC_ID_HEADER } from '../../src/runtime/api-request-diagnostic.ts'

const base = 'https://private.test'
const main = { ...createLocalMainAdminContext(base), localNodeId: 'private-installation' }
const requestId = crypto.randomUUID()
function storage(t: test.TestContext) {
  const map = new Map<string, string>()
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value), removeItem: (key: string) => map.delete(key),
  } })
  t.after(() => { if (prior) Object.defineProperty(globalThis, 'localStorage', prior); else Reflect.deleteProperty(globalThis, 'localStorage') })
  return map
}

test('HTTP observation preserves transport identity and errors; only UUID v4 response IDs and counters survive', async () => {
  const recorder = createRecorder('android', 'private Chrome/141.2')
  const original = async (url: string) => {
    if (url === '/private') throw new Error('private')
    return new Response('private', { status: 503, headers: { [DIAGNOSTIC_ID_HEADER]: url.slice(1) } })
  }
  const target = { fetch: original, location: { href: base } } as unknown as typeof globalThis
  const stop = observeHttp(target, () => recorder.http)
  assert.equal(fetchTransportIdentity(target.fetch), original)
  await target.fetch('/private-id')
  await target.fetch('/' + requestId)
  await assert.rejects(target.fetch('/private'), /private/)
  stop()
  assert.equal(target.fetch, original)
  const report = recorder.report()
  assert.equal(report.webview, 141)
  assert.deepEqual(report.events.slice(1).map(e => [e.code, e.requestId, e.n]), [
    ['response', undefined, 503], ['response', requestId, 503], ['network', undefined, undefined],
  ])
  assert.doesNotMatch(JSON.stringify(report), /private/)
})

test('pool observes a delivered cursor once and a close without payload, raw generation, project or URL', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const recorder = createRecorder('desktop', '')
  const wire = socketFixture()
  const pool = createLiveClientPool((host, options) => createLiveClient(host, { ...wire.options, ...options }))
  t.after(() => pool.dispose())
  pool.observeSamples((_, sample) => recorder.live(sample))
  const topic = { kind: 'sessions', projectId: 'private' } as const
  let delivered = 0
  for (let i = 0; i < 2; i++) pool.client(base).subscribe(topic, { event() { delivered++ }, reset() {} })
  t.mock.timers.tick(0)
  const socket = await wire.open()
  socket.ack({ cursor: 'private:0' })
  socket.receive({ type: 'event', topic, cursor: 'private:5', payload: 'private' })
  socket.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'private' }))
  const report = recorder.report()
  assert.equal(delivered, 2)
  assert.deepEqual(report.events.filter(e => e.kind === 'cursor').map(e => [e.seq, e.generation]), [[5, 1]])
  assert.equal(report.events.at(-1)?.n, 1006)
  assert.doesNotMatch(JSON.stringify(report), /private/)
})

test('fault survives a busy stream but expires after five minutes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const recorder = createRecorder('ios', '')
  recorder.record('error', 'exception')
  for (let i = 0; i < 300; i++) recorder.live({ projectId: 'p', cursor: `private:${i}` })
  const report = recorder.report()
  assert.equal(report.events.length, 120)
  assert.equal(report.events[0].code, 'exception')
  assert.equal(report.events.at(-1)?.seq, 299)
  t.mock.timers.tick(300_001)
  assert.deepEqual(recorder.report().events.map(e => e.code), ['snapshot'])
})

test('journal isolates projects, installs, Main and re-pairing, ignores unsafe data and bounds submissions', async t => {
  const data = storage(t)
  const mobile = createMobileClientContext(base)
  const credentials = { version: 2 as const, origin: base, accessToken: 'private-grant', expiresAt: null }
  const scope = (await diagnosticScope(mobile, 'private', credentials))!
  const report = createRecorder('ios', '').report()
  assert.ok(saveReport(scope, 'recent', report))
  assert.equal(savedReports(scope).pending, undefined)
  assert.ok(saveReport(scope, 'pending', report))
  assert.equal(savedReports(scope).pending?.id, report.id)
  assert.notEqual(await diagnosticScope(mobile, 'other', credentials), scope)
  assert.notEqual(await diagnosticScope(mobile, 'private', { ...credentials, accessToken: 'new' }), scope)
  assert.notEqual(await diagnosticScope(createMobileClientContext('https://other.test'), 'private', { ...credentials, origin: 'https://other.test' }), scope)
  assert.notEqual(await diagnosticScope(main, 'p'), await diagnosticScope({ ...main, localNodeId: 'new' }, 'p'))
  assert.equal(await diagnosticScope({ ...main, mode: 'child' }, 'p'), undefined)
  assert.equal(await diagnosticScope(createLocalMainAdminContext(base), 'p'), undefined)
  for (let i = 0; i < 6; i++) assert.equal(saveReport((await diagnosticScope(main, `p${i}`))!, 'pending', report), i < 5)
  const [[key, raw]] = data
  assert.doesNotMatch(raw, /private/)
  data.set(key, raw.replaceAll('"version":1', '"token":"private","version":1'))
  assert.equal(savedReports(scope).pending, undefined)
  clearClientDiagnostics()
  assert.equal(data.size, 0)
})

test('no passive POST; user submission retries only in the same active project and cleans up on unmount', async t => {
  storage(t)
  const original = globalThis.fetch
  const calls: string[] = []
  const request = async (url: URL, init: RequestInit) => {
    assert.equal(url.href, base + '/projects/p/api/runtime/client-diagnostics')
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('Content-Type'), 'application/json')
    const { id } = JSON.parse(String(init.body))
    calls.push(id)
    if (calls.length === 1) throw new Error('private')
    return Response.json({ id })
  }
  const win = Object.assign(new EventTarget(), { fetch: request, location: { href: base } })
  Object.assign(globalThis, { window: win, document: new EventTarget(), fetch: request })
  t.after(() => { globalThis.fetch = original; Reflect.deleteProperty(globalThis, 'window'); Reflect.deleteProperty(globalThis, 'document') })
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} } as any)
  const project = ref('p')
  const pool = createLiveClientPool()
  let actions!: ReturnType<typeof useClientDiagnostics>
  const app = renderer.createApp({ setup() { actions = useClientDiagnostics(() => project.value); return () => null } })
  app.provide(liveTransportKey, pool).use(createInstallationContextProvider(main)).mount({})
  function until(predicate: () => boolean) {
    if (predicate()) return Promise.resolve()
    const done = new EventTarget()
    const stop = watch(predicate, ok => { if (ok) { stop(); done.dispatchEvent(new Event('ready')) } })
    return once(done, 'ready', { signal: AbortSignal.timeout(2000) })
  }
  await until(() => actions.canQueue.value)
  win.dispatchEvent(new Event('online'))
  assert.equal(calls.length, 0)
  actions.send()
  await until(() => actions.state.value === 'queued')
  project.value = 'other'
  await until(() => actions.canQueue.value)
  win.dispatchEvent(new Event('online'))
  assert.equal(calls.length, 1)
  project.value = 'p'
  await until(() => actions.state.value === 'sent')
  assert.deepEqual(calls, [actions.id.value, actions.id.value])
  app.unmount()
  assert.equal(win.fetch, request)
  pool.dispose()
})

test('expired submissions are pruned; unauthorised or malformed receipts are not replayed', async t => {
  storage(t)
  const scope = (await diagnosticScope(main, 'p'))!
  const report = createRecorder('desktop', '').report()
  saveReport(scope, 'pending', { ...report, createdAt: Date.now() - 86_400_001 })
  assert.equal(savedReports(scope).pending, undefined)
  const request = () => sendReport(base, 'p', report, new AbortController().signal)
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  for (const response of [new Response(null, { status: 403 }), Response.json({ id: requestId }), new Response('bad')]) {
    globalThis.fetch = async () => response
    assert.equal(await request(), 'failed')
  }
  globalThis.fetch = async () => new Response(null, { status: 503 })
  assert.equal(await request(), 'retry')
})

test('older incidents retained across overflow appear once, in original time order', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const recorder = createRecorder('web', '')
  for (let seq = 1; seq <= 140; seq++) {
    t.mock.timers.tick(1)
    if (seq === 2 || seq === 23) recorder.record('error', 'exception', { seq })
    else recorder.live({ projectId: 'p', cursor: `fixture:${seq}` })
  }
  const { events } = recorder.report()
  assert.equal(events.length, 120)
  assert.deepEqual(events.filter(event => event.kind === 'error').map(event => event.seq), [2, 23])
  assert.ok(events.every((event, i) => !i || events[i - 1].at < event.at))
  assert.deepEqual(events.slice(-96).map(e => e.seq), Array.from({ length: 96 }, (_, i) => i + 45))
})
