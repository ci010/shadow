import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { watch } from 'vue'
import { createMobileSession } from './mobile-client.ts'
import { createMobileOffline, type OfflineBridge } from './mobile-offline.ts'

const target = { kind: 'iroh', endpointId: 'a'.repeat(64), addresses: ['192.168.1.2:4321'] }
const grant = { version: 2, accessToken: 'synthetic-opaque-token', expiresAt: null, target, peerId: 'b'.repeat(64) }
function fixture(t: TestContext) {
  const state = { response: 200, scope: '', value: null as string | null, writes: 0, checks: 0, prompts: 0, clears: 0, token: grant.accessToken }
  const bridge: OfflineBridge = {
    async read({ scope }) { return { value: state.scope === scope ? state.value : null } },
    async unlock({ scope }) { state.prompts++; return { value: state.scope === scope ? state.value : null } },
    async write({ scope, value }) { state.scope = scope; state.value = value; state.writes++ },
    async clear() { state.value = null; state.clears++ },
  }
  function boot() {
    const session = createMobileSession({
      async get() { return { value: JSON.stringify({ ...grant, accessToken: state.token }) } }, async set() {},
      async remove() { await bridge.clear() },
    }, async url => {
      if (String(url).endsWith('/target')) return Response.json(target)
      state.checks++
      return state.response === 200 ? Response.json({ version: 2, authenticated: true, expiresAt: null }) : new Response(null, { status: state.response })
    }, { async open() { return { origin: 'http://127.0.0.1:12345', peerId: grant.peerId } },
      async update() {}, async close() {}, async status() { return { path: 'direct' } } })
    const cache = createMobileOffline(session, bridge)
    const stop = () => { cache.dispose(); session.dispose() }
    t.after(stop)
    return { session, cache, stop, async connect() {
      await session.load()
      if (!cache.ready.value) await new Promise<void>(resolve => {
        const unwatch = watch(cache.ready, ready => { if (ready) { unwatch(); resolve() } })
      })
    } }
  }
  return { state, bridge, boot }
}

test('encrypted copy is grant scoped and bounded; only verified readers hydrate online drafts', async t => {
  const { boot, state } = fixture(t)
  const a = boot()
  await a.connect()
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: `web:${i}`, title: 'Title ' + i }))
  a.cache.rememberChat('p', 'web:49', 'Old', Array.from({ length: 60 }, (_, n) => ({ role: 'assistant', text: 'Number ' + n })))
  a.cache.rememberDraft('p', 'web:49', 'unsent')
  a.cache.rememberDraft('q', 'web:49', 'different')
  a.cache.rememberList('p', rows)
  a.session.setActive(false)
  await a.cache.flush()
  assert.equal(a.cache.draft('p', 'web:49'), '')
  assert.match(state.scope, /^[a-f\d]{64}$/)
  assert.ok(!state.value!.includes(grant.accessToken))
  assert.equal(JSON.parse(state.value!).lists[0].rows.length, 30)
  a.stop()
  const b = boot()
  assert.equal(b.cache.preview('p', 'web:49').length, 0)
  await b.connect()
  assert.equal(b.cache.preview('p', 'web:49').length, 40)
  assert.equal(b.cache.draft('p', 'web:49'), 'unsent')
  b.cache.rememberList('p', rows.slice(0, 10))
  assert.equal(b.cache.draft('p', 'web:49'), '')
  assert.equal(b.cache.draft('q', 'web:49'), 'different')
  await b.cache.flush(); b.stop()
  state.token = 'another-synthetic-opaque-token'
  const c = boot()
  await c.connect()
  assert.equal(c.cache.draft('q', 'web:49'), '')
})

test('offline confirmation can pause the Activity without granting app access; revocation destroys the copy', async t => {
  const { boot, state, bridge } = fixture(t)
  const { session, cache, connect } = boot()
  await connect()
  cache.rememberChat('p', 'web:1', 'Local', [{ role: 'assistant', text: '<img src="https://example.invalid">' }])
  await cache.flush()
  await cache.unlock()
  assert.equal(state.prompts, 0)
  state.response = 503
  await session.refresh()
  assert.equal(session.offlineAllowed.value, true)
  assert.equal(cache.ready.value, false)
  const before = state.checks
  const real = bridge.unlock
  bridge.unlock = async options => {
    session.setActive(false); session.online()
    assert.equal(cache.reading.value, undefined)
    session.setActive(true)
    return real(options)
  }
  await cache.unlock()
  assert.equal(state.checks, before)
  assert.ok(cache.reading.value)
  assert.equal(session.signal().aborted, true)
  assert.equal(cache.ready.value, false)
  assert.equal(cache.preview('p', 'web:1').length, 0)
  session.setActive(false)
  assert.equal(cache.reading.value, undefined)
  state.response = 401
  session.setActive(true)
  await setImmediate()
  assert.equal(session.view.value, 'pairing')
  assert.equal(state.value, null)
  assert.equal(session.offlineAllowed.value, false)
})

test('unlock cancellation, expired copy and protocol failure never reveal old data', async t => {
  const { boot, state, bridge } = fixture(t)
  const { session, cache, connect } = boot()
  await connect()
  cache.rememberDraft('p', 'draft:one', 'local only')
  await cache.flush()
  state.response = 504
  await session.refresh()
  const real = bridge.unlock
  bridge.unlock = async () => { throw new Error('cancel') }
  await cache.unlock()
  assert.ok(cache.unlockFailed.value && !cache.reading.value)
  state.value = JSON.stringify({ ...JSON.parse(state.value!), verifiedAt: Date.now() - 86400001 })
  bridge.unlock = real
  await cache.unlock()
  assert.ok(cache.unlockFailed.value && !cache.reading.value)
  state.response = 403
  await session.refresh()
  assert.equal(session.offlineAllowed.value, false)
  await cache.unlock()
  assert.equal(state.prompts, 1)
})

test('disabling local copies purges in-flight writes and suppresses new persisted data', async t => {
  const { boot, state, bridge } = fixture(t)
  const { cache, connect } = boot()
  await connect()
  const gate = Promise.withResolvers<void>()
  const real = bridge.write
  bridge.write = async data => { await gate.promise; await real(data) }
  cache.rememberDraft('p', 'draft:one', 'typed')
  void cache.flush()
  await setImmediate()
  cache.setEnabled(false)
  cache.rememberDraft('p', 'draft:two', 'ignored')
  gate.resolve()
  await cache.flush()
  assert.equal(state.clears, 1)
  assert.equal(state.value, null)
  assert.equal(cache.draft('p', 'draft:one'), '')
})

test('cold launch prunes removed projects before extending the offline window', async t => {
  const { boot, state } = fixture(t)
  const a = boot()
  await a.connect()
  a.cache.rememberList('gone', [{ id: 'web:1', title: 'old' }])
  a.cache.rememberChat('gone', 'web:1', 'old', [{ role: 'assistant', text: 'obsolete' }])
  a.cache.rememberDraft('gone', 'draft:test', 'pending')
  a.cache.rememberDraft('keep', 'draft:test', 'retained')
  await a.cache.flush(); a.stop()
  const old = Date.now() - 86_400_100
  state.value = JSON.stringify({ ...JSON.parse(state.value!), verifiedAt: old })
  const b = boot()
  await b.connect(); await b.cache.flush()
  assert.equal(JSON.parse(state.value!).verifiedAt, old)
  b.cache.reconcileProjects(['keep']); await b.cache.flush()
  assert.equal(b.cache.draft('gone', 'draft:test'), '')
  assert.deepEqual(b.cache.preview('gone', 'web:1'), [])
  assert.equal(b.cache.draft('keep', 'draft:test'), 'retained')
  assert.ok(!state.value!.includes('gone'))
  assert.ok(JSON.parse(state.value!).verifiedAt > old)
})
