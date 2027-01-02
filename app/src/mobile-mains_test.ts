import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { watch } from 'vue'
import { createMobileSession, type CredentialStore, type MobileSession } from './mobile-client.ts'
import type { PhoneTarget, ShadowIroh } from './mobile-iroh.ts'
import { createMobileOffline, type MobileOffline } from './mobile-offline.ts'

const home = 'a'.repeat(64), office = 'b'.repeat(64), phone = 'c'.repeat(64)
const target = (endpointId: string): PhoneTarget => ({ kind: 'iroh', endpointId, addresses: ['192.168.1.10:4321'] })
const grant = (id: string) => ({ version: 2, expiresAt: null, accessToken: `synthetic-token-${id[0]}`, target: target(id), peerId: phone })
const code = 'abcd'.repeat(6)
function fixture(t: TestContext) {
  const state = {
    saved: JSON.stringify(grant(home)) as string | null, found: [] as string[], opened: '', paired: 0,
    deleted: [] as string[], checks: [] as string[], probes: 0, failWrite: false, denyPair: false, revoked: '', offline: '',
  }
  const store: CredentialStore = {
    async get() { return { value: state.saved } },
    async set({ value }) { if (state.failWrite) throw new Error(); state.saved = value },
    async remove() { state.saved = null },
  }
  const bridge: ShadowIroh = {
    async discover({ endpointIds }) {
      state.probes++
      assert.deepEqual(endpointIds.toSorted(), [home, office])
      return { endpointIds: state.found }
    },
    async open({ target: { endpointId }, create }) {
      assert.equal(create, false)
      assert.ok(!state.opened || state.opened === endpointId, 'switch must close the old tunnel first')
      state.opened = endpointId
      return { origin: 'http://127.0.0.1:' + (endpointId === home ? 49001 : 49002), peerId: phone }
    },
    async close() { state.opened = '' }, async update() {}, async status() { return { path: 'direct' } },
  }
  const copies = new Map<string, string>()
  function boot() {
    let cache: MobileOffline
    const session = createMobileSession(store, async (input, init) => {
      const url = new URL(String(input)), id = state.opened
      const auth = new Headers(init?.headers).get('authorization')
      if (init?.method === 'DELETE') state.deleted.push(id)
      assert.equal(url.port, id === home ? '49001' : '49002')
      if (url.pathname.endsWith('/pair')) {
        state.paired++
        assert.equal(auth, null)
        return state.denyPair ? new Response(null, { status: 401 }) : Response.json(grant(id))
      }
      assert.equal(auth, 'Bearer ' + grant(id).accessToken)
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      if (url.pathname.endsWith('/target')) return Response.json(target(id))
      state.checks.push(id)
      if (state.offline === id) throw new TypeError('offline')
      return state.revoked === id ? new Response(null, { status: 401 }) : Response.json({ version: 2, expiresAt: null, authenticated: true })
    }, bridge, { resetNavigation() {}, async removeOffline(grant) { await cache.remove(grant) } })
    cache = createMobileOffline(session, {
      async read({ scope }) { return { value: copies.get(scope) ?? null } },
      async write({ scope, value }) { copies.set(scope, value) },
      async remove({ scope }) { copies.delete(scope) }, async clear() { copies.clear() }, async unlock() { return { value: null } },
    })
    const dispose = () => { cache.dispose(); session.dispose() }
    t.after(dispose)
    return { session, cache, dispose }
  }
  return { state, boot, bridge, copies, store }
}
async function resume(session: MobileSession) {
  session.setActive(false)
  session.setActive(true)
  await setImmediate()
  if (session.view.value === 'loading') await new Promise<void>(resolve => {
    const stop = watch(session.view, view => { if (view !== 'loading') { stop(); resolve() } })
  })
}
async function ready(cache: MobileOffline) {
  if (!cache.ready.value) await new Promise<void>(resolve => {
    const stop = watch(cache.ready, ok => { if (ok) { stop(); resolve() } })
  })
}

test('add office from an unreachable legacy Main without losing home, then match on launch and resume', async t => {
  const { state, boot } = fixture(t)
  const a = boot()
  state.offline = home
  await a.session.load()
  assert.equal(a.session.view.value, 'error')
  await a.session.addMain()
  await resume(a.session) // copying an invitation from another Activity
  assert.equal(a.session.view.value, 'pairing')
  await a.session.pair(target(office), code, false, '公司')
  assert.equal(a.session.view.value, 'connected')
  assert.equal(a.session.mains.value.length, 2)
  assert.equal(state.probes, 0)
  assert.doesNotMatch(state.saved!, /127\.0\.0\.1|shadow-phone.invalid|abcdabcd/)
  a.dispose()
  await setImmediate()
  state.offline = ''
  state.found = [home]
  const { session } = boot()
  await session.load()
  assert.equal(session.currentMain.value, home)
  assert.equal(session.view.value, 'connected')
  assert.equal(session.mains.value.find(row => row.id === office)?.name, '公司')
  assert.equal(state.probes, 1)
  const prior = session.signal()
  state.found = [office]
  await resume(session)
  assert.ok(prior.aborted)
  assert.equal(session.currentMain.value, office)
  assert.equal(session.view.value, 'connected')
  assert.deepEqual(state.checks, [home, home, office])
  assert.equal(state.paired, 1)
  assert.deepEqual(state.deleted, [])
})

test('multiple local replies keep a local selection; picker and manual switch do not rematch', async t => {
  const { state, boot } = fixture(t)
  const { session } = boot()
  await session.load(); await session.addMain(); await session.pair(target(office), code)
  state.found = [home, office]
  await resume(session)
  assert.equal(session.currentMain.value, office)
  state.found = [home]
  const done = session.beginFilePicker()
  await resume(session); done()
  assert.equal(session.currentMain.value, office)
  state.found = [office]
  await session.selectMain(home)
  assert.equal(session.currentMain.value, home)
  assert.equal(state.probes, 1)
  assert.deepEqual(state.deleted, [])
})

for (const relays of [[], [home], [home, office]]) test(`no LAN reply with ${relays.length} relays waits for a choice before dialing`, async t => {
  const { state, boot, bridge } = fixture(t)
  const previous = state.saved = JSON.stringify({ format: 'shadow-iroh-mains-v1', mains: [office, home].map(id => ({
    name: id === home ? 'Home' : 'Office', grant: { ...grant(id), target: { ...target(id),
      ...(relays.includes(id) ? { relayUrl: 'https://relay.example' } : {}) } },
  })) })
  const open = t.mock.method(bridge, 'open')
  const { session } = boot()
  await session.load()
  session.online(); await setImmediate()
  assert.equal(session.view.value, 'choosing')
  assert.equal(session.credentials(), undefined)
  assert.equal(session.currentMain.value, '')
  assert.equal(session.busy.value, false)
  assert.equal(open.mock.callCount(), 0)
  assert.deepEqual(state.checks, [])
  assert.equal(state.saved, previous)
  assert.deepEqual(session.mains.value.filter(row => row.relay).map(row => row.id).sort(), relays)
  assert.doesNotMatch(JSON.stringify(session.mains.value), /relay.example|synthetic-token/)
  state.offline = home
  await session.selectMain(home)
  assert.equal(session.view.value, 'error')
  session.online(); await setImmediate()
  assert.deepEqual(state.checks, [home, home])
  assert.equal(state.probes, 1)
  await session.selectMain(office)
  assert.equal(session.view.value, 'connected')
  const prior = session.signal()
  const attempts = open.mock.callCount()
  await resume(session)
  assert.ok(prior.aborted)
  assert.equal(session.view.value, 'choosing')
  assert.equal(state.opened, '')
  assert.equal(open.mock.callCount(), attempts)
  assert.deepEqual(state.deleted, [])
  await session.addMain()
  assert.equal(session.view.value, 'pairing')
  assert.equal(session.mains.value.length, 2)
})

test('failed discovery or a foreign reply cannot start a remote connection; a later LAN match can', async t => {
  const { state, bridge, boot } = fixture(t)
  const { session } = boot()
  await session.load(); await session.addMain(); await session.pair(target(office), code)
  const discover = bridge.discover
  bridge.discover = async () => { throw new Error('discovery unavailable') }
  await resume(session)
  assert.equal(session.view.value, 'choosing')
  bridge.discover = discover
  state.found = [phone]
  await resume(session)
  assert.equal(session.view.value, 'choosing')
  assert.deepEqual(state.checks, [home])
  state.found = [office]
  await resume(session)
  assert.equal(session.view.value, 'connected')
  assert.equal(session.currentMain.value, office)
})

test('pairing rejection, cleartext fallback and failed secure write cannot overwrite a saved grant', async t => {
  const { state, boot } = fixture(t)
  const { session } = boot()
  const initial = state.saved
  await session.load(); await session.addMain()
  await session.pair('http://192.168.1.10', code, true)
  assert.equal(state.paired, 0)
  state.denyPair = true
  await session.pair(target(office), code)
  assert.equal(state.saved, initial)
  state.failWrite = true; state.denyPair = false
  await session.pair(target(office), code)
  assert.equal(state.saved, initial)
  assert.deepEqual(state.deleted, [office])
  await session.selectMain(home)
  assert.equal(session.view.value, 'connected')
})

for (const revoked of [false, true]) test(`separate drafts and removal of just one authorization (remote revoke: ${revoked})`, async t => {
  const { state, boot, copies } = fixture(t)
  const { session, cache } = boot()
  await session.load(); await ready(cache)
  cache.rememberDraft('default', 'draft:shared', 'home text')
  await session.addMain(); await session.pair(target(office), code); await ready(cache)
  assert.equal(cache.draft('default', 'draft:shared'), '')
  cache.rememberDraft('default', 'draft:shared', 'work text')
  await session.selectMain(home); await ready(cache)
  assert.equal(cache.draft('default', 'draft:shared'), 'home text')
  assert.equal(copies.size, 2)
  if (revoked) { state.revoked = home; await session.refresh() } else await session.disconnect()
  assert.equal(session.view.value, 'pairing')
  assert.deepEqual(session.mains.value.map(row => row.id), [office])
  assert.equal(copies.size, 1)
  assert.ok(!state.saved?.includes(grant(home).accessToken))
  await session.selectMain(office); await ready(cache)
  assert.equal(cache.draft('default', 'draft:shared'), 'work text')
  assert.deepEqual(state.deleted, revoked ? [] : [home])
})

test('a late discovery cannot override a manual choice or change its preferred grant', async t => {
  const { state, bridge, boot } = fixture(t)
  const { session } = boot()
  await session.load(); await session.addMain(); await session.pair(target(office), code)
  const delayed = Promise.withResolvers<{ endpointIds: string[] }>()
  bridge.discover = async () => delayed.promise
  session.setActive(false); session.setActive(true)
  await session.selectMain(home)
  delayed.resolve({ endpointIds: [office] }); await setImmediate()
  assert.equal(session.currentMain.value, home)
  assert.equal(state.opened, home)
  assert.equal(session.view.value, 'connected')
})

test('a failed secure read never turns disconnect into a global erase', async t => {
  const { state, store, boot } = fixture(t)
  const { session } = boot()
  const saved = state.saved
  store.get = async () => { throw new Error('locked') }
  await session.load(); await session.disconnect()
  assert.equal(session.view.value, 'error')
  assert.equal(state.saved, saved)
  assert.deepEqual(state.deleted, [])
})

test('a delayed failed office write cannot roll back through the reopened home tunnel', async t => {
  const { state, store, boot } = fixture(t)
  const { session } = boot()
  const writing = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>()
  await session.load(); await session.addMain()
  store.set = async () => { writing.resolve(); await pending.promise }
  const pairing = session.pair(target(office), code)
  await writing.promise
  session.setActive(false); session.setActive(true)
  await session.selectMain(home)
  assert.equal(session.view.value, 'connected')
  pending.reject(new Error('write failed'))
  await pairing
  assert.deepEqual(state.deleted, [])
  assert.equal(state.opened, home)
  assert.equal(session.currentMain.value, home)
})
