import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test, { type TestContext } from 'node:test'
import { TaskbarActivity } from './taskbar-activity.js'

class FakeWindow extends EventEmitter {
  destroyed = false
  readonly progress: unknown[][] = []
  isDestroyed = () => this.destroyed
  setProgressBar = (value: number, options?: { mode: 'indeterminate' }) => {
    assert.equal(this.destroyed, false)
    this.progress.push(options ? [value, options] : [value])
  }
}

const authorization = { apiBase: 'http://127.0.0.1:3123', launchToken: 'synthetic-taskbar-token' }
const settle = () => new Promise(resolve => setImmediate(resolve))
const snapshot = (working: boolean) => Response.json({ working })
const active = [2, { mode: 'indeterminate' }]

function fixture(t: TestContext) {
  const window = new FakeWindow()
  const errors: string[] = []
  const calls: { url: URL; init: RequestInit }[] = []
  const server = { respond: () => snapshot(false) }
  const activity = new TaskbarActivity(window, {
    onError: message => { errors.push(message) },
    fetch: async (input, init) => {
      calls.push({ url: new URL(input), init: init! })
      return server.respond()
    },
  })
  t.after(() => activity.dispose())
  return { window, activity, server, errors, calls }
}

test('native progress polls only the authenticated aggregate once per 1500 ms, even while working', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t)
  assert.equal(f.calls.length, 0, 'No requests before Main authorization')
  f.activity.setAuthorization(authorization)
  await settle()
  f.activity.setAuthorization({ ...authorization })
  t.mock.timers.tick(1499)
  assert.equal(f.calls.length, 1)
  f.server.respond = () => snapshot(true)
  t.mock.timers.tick(1)
  await settle()
  assert.deepEqual(f.window.progress, [[-1], active])
  for (let i = 2; i < 40; i++) {
    t.mock.timers.tick(1500)
    await settle()
  }
  assert.equal(f.calls.length, 40)
  for (const { url, init } of f.calls) {
    assert.equal(url.href, `${authorization.apiBase}/api/taskbar-activity`)
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'error')
    assert.equal(init.cache, 'no-store')
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${authorization.launchToken}`)
  }
  assert.equal(f.window.progress.length, 2, 'Do not reset the native animation on each snapshot')
  f.server.respond = () => snapshot(false)
  t.mock.timers.tick(1500)
  await settle()
  assert.deepEqual(f.window.progress.at(-1), [-1])
  assert.deepEqual(f.errors, [])
})

test('failed snapshots clear stale progress, deduplicate diagnostics and recover without a catalog fallback', async t => {
  const f = fixture(t)
  f.server.respond = () => snapshot(true)
  f.activity.setAuthorization(authorization)
  await settle()
  for (const status of [401, 403, 404, 503]) {
    f.server.respond = () => Response.json({ working: true }, { status })
    const before = f.calls.length
    await f.activity.refresh()
    await f.activity.refresh()
    assert.equal(f.calls.length - before, 2)
    assert.deepEqual(f.window.progress.at(-1), [-1])
    assert.match(f.errors.at(-1)!, new RegExp(`HTTP ${status}`))
    f.server.respond = () => snapshot(true)
    await f.activity.refresh()
    assert.deepEqual(f.window.progress.at(-1), active)
  }
  assert.equal(f.errors.length, 4)
})

test('invalid responses cannot start progress or leak response and transport details', async t => {
  const f = fixture(t)
  f.activity.setAuthorization(authorization)
  await settle()
  for (const body of [null, {}, [], { working: 'true' }, { working: 1 }]) {
    f.server.respond = () => Response.json(body)
    await f.activity.refresh()
  }
  f.server.respond = () => new Response('synthetic-detail')
  await f.activity.refresh()
  f.server.respond = () => new Response('synthetic-detail', { headers: { 'Content-Type': 'application/json' } })
  await f.activity.refresh()
  f.server.respond = () => { throw new Error('synthetic-detail') }
  await f.activity.refresh()
  assert.deepEqual(f.window.progress, [[-1]])
  assert.deepEqual(f.errors, ['Invalid taskbar activity snapshot', 'Taskbar activity response is not JSON', 'Could not read Main activity'])
})

test('revoked or replaced authorization aborts reads and stale results cannot restore progress', async t => {
  const window = new FakeWindow()
  const requests: { url: URL; init: RequestInit; resolve: (response: Response) => void }[] = []
  const activity = new TaskbarActivity(window, {
    fetch: (input, init) => new Promise(resolve => { requests.push({ url: new URL(input), init: init!, resolve }) }),
    onError: message => assert.fail(message),
  })
  t.after(() => activity.dispose())
  activity.setAuthorization(authorization)
  activity.setAuthorization({ ...authorization, apiBase: 'http://127.0.0.1:3133', launchToken: 'new-synthetic-token' })
  assert.equal(requests[0]!.init.signal!.aborted, true)
  assert.equal(requests[1]!.url.origin, 'http://127.0.0.1:3133')
  assert.equal(new Headers(requests[1]!.init.headers).get('authorization'), 'Bearer new-synthetic-token')
  requests[0]!.resolve(snapshot(true))
  await settle()
  activity.setAuthorization(null)
  assert.equal(requests[1]!.init.signal!.aborted, true)
  requests[1]!.resolve(snapshot(true))
  await settle()
  activity.setAuthorization(authorization)
  activity.dispose()
  requests[2]!.resolve(snapshot(true))
  await settle()
  assert.equal(requests[2]!.init.signal!.aborted, true)
  assert.deepEqual(window.progress, [[-1]])
})

test('native polling does not depend on renderer visibility and closes with its window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t)
  f.activity.setAuthorization(authorization)
  await settle()
  f.server.respond = () => snapshot(true)
  t.mock.timers.tick(1500)
  await settle()
  assert.deepEqual(f.window.progress.at(-1), active)
  const calls = f.calls.length
  f.window.destroyed = true
  f.window.emit('closed')
  assert.equal(f.window.listenerCount('closed'), 0)
  t.mock.timers.tick(30_000)
  await settle()
  assert.equal(f.calls.length, calls)
  assert.equal(f.window.progress.length, 2, 'Never call a destroyed BrowserWindow')
})

test('timeouts abort a hung poll, report the failure and retry without overlapping requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const window = new FakeWindow()
  const errors: string[] = []
  const signals: AbortSignal[] = []
  const activity = new TaskbarActivity(window, {
    onError: message => { errors.push(message) },
    fetch: (_input, init) => new Promise((resolve, reject) => {
      const signal = init!.signal!
      signals.push(signal)
      if (signals.length > 1) resolve(snapshot(true))
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  })
  t.after(() => activity.dispose())
  activity.setAuthorization(authorization)
  await activity.refresh()
  assert.equal(signals.length, 1)
  t.mock.timers.tick(5000)
  await settle()
  assert.equal(signals[0]!.aborted, true)
  assert.match(errors[0]!, /timed out/)
  t.mock.timers.tick(1500)
  assert.equal(signals.length, 2)
  await settle()
  assert.deepEqual(window.progress.at(-1), active)
})

test('only authenticated loopback origins are accepted', t => {
  const f = fixture(t)
  for (const apiBase of ['https://example.com', 'http://localhost:3123', 'http://127.0.0.1:3123/projects/default', 'http://user:pass@127.0.0.1:3123']) {
    assert.throws(() => f.activity.setAuthorization({ ...authorization, apiBase }), /authenticated loopback/)
  }
  assert.throws(() => f.activity.setAuthorization({ ...authorization, launchToken: '' }), /authenticated loopback/)
  assert.equal(f.calls.length, 0)
})
