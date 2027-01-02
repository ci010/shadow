import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createMobileSession } from './mobile-client.ts'
import type { PhoneTarget, ShadowIroh } from './mobile-iroh.ts'

const wifi = 'http://127.0.0.1:41001'
const cellular = 'http://127.0.0.1:41002'
const target: PhoneTarget = { kind: 'iroh', endpointId: 'a'.repeat(64), addresses: ['10.0.0.8:4455'], relayUrl: 'https://relay.example' }
const peerId = 'b'.repeat(64)
const token = 'synthetic-phone-authorization'
function fixture(t: TestContext, initial = target) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let saved = JSON.stringify({ version: 2, expiresAt: null, target: initial, peerId, accessToken: token })
  const state = {
    status: 200, cellStatus: 200, opens: [] as boolean[], urls: [] as string[], available: true,
    closes: 0, route: initial, saveFails: false, origin: '',
    lost: (_event: { origin: string }) => {},
  }
  const native: ShadowIroh = {
    addListener: async (_name, callback) => { state.lost = callback; return { async remove() {} } },
    async open({ target: hint, create, cellular: requested }) {
      state.opens.push(!!requested)
      assert.equal(hint.endpointId, target.endpointId)
      assert.equal(create, false)
      if (requested) assert.equal(state.origin, wifi)
      const use = requested && state.available
      state.origin = use ? cellular : wifi
      return { origin: state.origin, peerId, cellular: use }
    },
    async close() { state.closes++; state.origin = '' },
    async update() {}, async status() { return { path: 'direct' } },
  }
  const session = createMobileSession({
    async get() { return { value: saved } },
    async set({ value }) { if (state.saveFails) throw new Error(); saved = value },
    async remove() { saved = '' },
  }, async (input, init) => {
    const url = new URL(String(input))
    state.urls.push(url.href)
    assert.equal(url.origin, state.origin)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + token)
    if (url.pathname.endsWith('/target')) return Response.json(state.route)
    const status = url.origin === cellular ? state.cellStatus : state.status
    if (!status) throw new TypeError('no route')
    return Response.json({ authenticated: true, version: 2, expiresAt: null }, { status })
  }, native)
  t.after(() => session.dispose())
  return { session, state, native, saved: () => saved }
}

test('Wi-Fi first, opt in on error, then verify the same Main via cellular; opt out restores default', async t => {
  const { session, state, saved } = fixture(t)
  const original = saved()
  state.status = 0
  await session.load()
  assert.equal(session.cellularFallback.value, false)
  session.online(); await setImmediate()
  assert.deepEqual(state.opens, [false, false])
  session.setCellularFallback(true); await setImmediate()
  assert.deepEqual(state.opens, [false, false, true])
  assert.equal(session.view.value, 'connected')
  assert.equal(session.usingCellular.value, true)
  assert.equal(session.path.value, 'direct')
  assert.equal(session.credentials()?.origin, cellular)
  assert.equal(saved(), original)
  const signal = session.signal()
  state.status = 200
  session.setCellularFallback(false); await setImmediate()
  assert.ok(signal.aborted)
  assert.equal(state.closes, 1)
  assert.equal(session.usingCellular.value, false)
  assert.equal(session.credentials()?.origin, wifi)
  assert.equal(session.view.value, 'connected')
  assert.ok(state.urls.every(url => url.endsWith('/session') || url.endsWith('/target')))
})

test('resume retries a failed verification on cellular; loss and stale notifications are scoped', async t => {
  const { session, state } = fixture(t)
  await session.load()
  session.setCellularFallback(true)
  assert.deepEqual(state.opens, [false])
  session.setActive(false)
  state.status = 503
  session.setActive(true); await setImmediate()
  assert.equal(session.view.value, 'error')
  t.mock.timers.tick(1000); await setImmediate()
  assert.deepEqual(state.opens, [false, false, true])
  assert.equal(session.usingCellular.value, true)
  state.lost({ origin: wifi }); await setImmediate()
  assert.equal(session.usingCellular.value, true)
  state.status = 200
  state.lost({ origin: cellular }); await setImmediate()
  assert.equal(session.usingCellular.value, false)
  assert.equal(session.credentials()?.origin, wifi)
  assert.equal(session.view.value, 'connected')
})

test('a failed mobile attempt releases the network and backs off; no fallbacks while paused', async t => {
  const { session, state } = fixture(t)
  state.status = state.cellStatus = 0
  await session.load()
  session.setCellularFallback(true); await setImmediate()
  assert.equal(state.closes, 1)
  assert.equal(session.view.value, 'error')
  assert.equal(session.usingCellular.value, false)
  session.online(); await setImmediate()
  assert.deepEqual(state.opens, [false, true, false])
  session.setActive(false)
  t.mock.timers.tick(120_000); await setImmediate()
  assert.deepEqual(state.opens, [false, true, false])
})

test('ineligible or absent cellular service is not reported as active', async t => {
  const { session, state } = fixture(t)
  state.status = 504
  await session.load()
  state.available = false; state.status = 200
  session.setCellularFallback(true); await setImmediate()
  assert.deepEqual(state.opens, [false, true])
  assert.equal(session.view.value, 'connected')
  assert.equal(session.usingCellular.value, false)
  assert.equal(session.credentials()?.origin, wifi)
})

for (const code of [401, 403]) test(`authorization failure ${code} does not trigger mobile data`, async t => {
  const { session, state } = fixture(t)
  await session.load()
  session.setCellularFallback(true)
  state.status = code
  await session.refresh()
  t.mock.timers.tick(30_000); await setImmediate()
  assert.deepEqual(state.opens, [false, false])
  assert.equal(session.view.value, code === 401 ? 'pairing' : 'error')
})

test('LAN-only grants cannot be moved to a cellular network', async t => {
  const { relayUrl, ...lan } = target
  const { session, state } = fixture(t, lan)
  state.status = 0
  await session.load()
  session.setCellularFallback(true)
  session.online(); await setImmediate()
  assert.deepEqual(state.opens, [false, false])
  assert.equal(session.cellularFallback.value, false)
})

test('relay withdrawal shuts down cellular even if saving the new route fails', async t => {
  const { session, state } = fixture(t)
  state.status = 0
  await session.load()
  session.setCellularFallback(true); await setImmediate()
  assert.equal(session.usingCellular.value, true)
  const { relayUrl, ...lan } = target
  state.route = lan; state.status = 200; state.saveFails = true
  t.mock.timers.tick(20_000); await setImmediate()
  assert.equal(state.closes, 1)
  assert.equal(session.usingCellular.value, false)
  assert.equal(session.credentials()?.origin, wifi)
  assert.equal(session.credentials()?.target?.relayUrl, undefined)
})

test('disabling during mobile acquisition drops the late port before sending credentials', async t => {
  const { session, state, native } = fixture(t)
  state.status = 0
  await session.load()
  const opening = Promise.withResolvers<void>()
  const original = native.open
  native.open = async options => {
    const result = await original(options)
    if (options.cellular) await opening.promise
    return result
  }
  session.setCellularFallback(true); await setImmediate()
  state.status = 200
  session.setCellularFallback(false); opening.resolve(); await setImmediate()
  assert.equal(state.closes, 1)
  assert.equal(session.view.value, 'connected')
  assert.ok(state.urls.every(url => url.startsWith(wifi)))
})

test('foreground loss confirms the session failure before a cellular retry; a healthy session stays on Wi-Fi', async t => {
  const { session, state, native } = fixture(t)
  await session.load()
  session.setCellularFallback(true)
  native.status = async () => ({ path: 'offline' })
  t.mock.timers.tick(20_000); await setImmediate()
  assert.equal(session.view.value, 'connected')
  assert.deepEqual(state.opens, [false, false])
  state.status = 0
  t.mock.timers.tick(20_000); await setImmediate()
  assert.equal(session.view.value, 'error')
  native.status = async () => ({ path: 'relay' })
  t.mock.timers.tick(1000); await setImmediate()
  assert.deepEqual(state.opens, [false, false, false, true])
  assert.equal(session.view.value, 'connected')
  assert.equal(session.usingCellular.value, true)
  assert.equal(session.path.value, 'relay')
})

test('toggling after a failed mobile dial establishes a default tunnel before requesting another lease', async t => {
  const { session, state } = fixture(t)
  state.status = state.cellStatus = 0
  await session.load()
  session.setCellularFallback(true); await setImmediate()
  assert.equal(state.origin, '')
  session.setCellularFallback(false); session.setCellularFallback(true); await setImmediate()
  assert.deepEqual(state.opens, [false, true, false])
  state.cellStatus = 200
  session.online(); await setImmediate()
  assert.deepEqual(state.opens, [false, true, false, true])
  assert.equal(session.view.value, 'connected')
})
