import assert from 'node:assert/strict'
import { subscribeHub } from '../testing/live-socket.ts'
import test from 'node:test'
import { OrganizationController } from './organization-controller.ts'
import { createProjectScope } from './scope.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { WorkflowRuntime } from '../workflows/runtime.ts'

test('independent organizer has no automatic admission, and disable/stop abort explicit full or delta work', async () => {
  const scope = createProjectScope('fixture')
  let calls = 0
  const controller = new OrganizationController({ scope, changed() {}, organize: async (_mode, signal, automatic) => {
    assert.equal(automatic, false)
    calls++
    await new Promise<void>((_resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  } })
  try {
    assert.equal(calls, 0)
    controller.update(false)
    await assert.rejects(controller.organize(new AbortController().signal), /organization_disabled/)
    assert.equal(calls, 0)
    controller.update(true)
    const full = controller.organize(new AbortController().signal, 'full')
    assert.equal(calls, 1)
    assert.equal(controller.status().running, true)
    await assert.rejects(controller.organize(new AbortController().signal, 'delta'), /already running/)
    const disabled = assert.rejects(full, /organization_disabled/)
    controller.update(false)
    await disabled
    assert.equal(controller.status().running, false)
    controller.update(true)
    assert.equal(calls, 1, 're-enabling never replays observation or organization')
    const delta = controller.organize(new AbortController().signal, 'delta')
    const stopped = assert.rejects(delta, /organization_stopped/)
    await controller.stop()
    await stopped
    assert.equal(calls, 2)
    await assert.rejects(controller.organize(new AbortController().signal), /organization_stopped/)
    assert.equal(calls, 2)
  } finally { await controller.stop(); scope.close() }
})

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) { if (check()) return; await sleep(2) }
  assert.fail('condition did not settle')
}

test('startup preflight skips unchanged candidates; debounce drains bounded delta and retries failure', async () => {
  const scope = createProjectScope('fixture')
  let candidates = 0, calls = 0, checks = 0, fail = true
  const controller = new OrganizationController({ scope, changed() {}, debounceMs: 5, maxWaitMs: 15, retryMs: 5,
    hasDelta: async () => { checks++; return candidates > 0 },
    organize: async (mode, _signal, automatic) => {
      assert.equal(automatic, true)
      assert.equal(mode, 'delta'); calls++
      if (fail) { fail = false; throw new Error('fixture failure') }
      candidates--
    },
  })
  try {
    controller.start()
    await until(() => checks > 0)
    assert.equal(calls, 0)
    candidates = 2
    controller.notify(); controller.notify(); controller.notify()
    await until(() => candidates === 0)
    assert.equal(calls, 3, 'failure retried, both persisted candidates drained')
    await sleep(15)
    assert.equal(calls, 3)
  } finally { await controller.stop(); scope.close() }
})

test('hints during execution survive, manual stays single-flight, disable and stop cancel timers', async () => {
  const scope = createProjectScope('fixture')
  let candidates = 1, calls = 0, release: (() => void) | undefined
  const controller = new OrganizationController({ scope, changed() {}, debounceMs: 3, retryMs: 3,
    hasDelta: async () => candidates > 0,
    organize: async () => { calls++; candidates--; if (calls === 1) await new Promise<void>(resolve => { release = resolve }) },
  })
  try {
    controller.start()
    await until(() => !!release)
    await assert.rejects(controller.organize(new AbortController().signal), /already running/)
    candidates++
    controller.notify()
    release!()
    await until(() => calls === 2)
    controller.notify(); controller.update(false)
    await sleep(10)
    assert.equal(calls, 2)
    candidates++
    controller.update(true)
    await until(() => calls === 3)
    controller.notify()
    await controller.stop()
    await sleep(10)
    assert.equal(calls, 3)
  } finally { await controller.stop(); scope.close() }
})

test('continuous hints have a maximum debounce delay', async () => {
  const scope = createProjectScope('fixture')
  let calls = 0, candidates = true
  const controller = new OrganizationController({ scope, changed() {}, debounceMs: 30, maxWaitMs: 15,
    hasDelta: async () => candidates, organize: async () => { calls++; candidates = false },
  })
  const ticker = setInterval(() => controller.notify(), 2)
  try {
    controller.start()
    await until(() => calls === 1)
    assert.equal(calls, 1)
  } finally { clearInterval(ticker); await controller.stop(); scope.close() }
})

test('pre-ready hints never run until start; failed preflight exposes safe diagnostics and recovers', async () => {
  const scope = createProjectScope('fixture')
  let checks = 0, calls = 0, fail = true, pending = true
  const controller = new OrganizationController({ scope, changed() {}, debounceMs: 3, maxWaitMs: 5, retryMs: 40,
    hasDelta: async () => { checks++; if (fail) throw new Error('private fixture evidence'); return pending },
    organize: async () => { calls++; pending = false },
  })
  try {
    controller.notify(); controller.notify()
    await sleep(15)
    assert.equal(checks, 0)
    assert.equal(controller.status().nextAutomaticAt, undefined)
    controller.start()
    await until(() => !!controller.status().lastAutomaticError)
    assert.equal(controller.status().lastAutomaticError, 'organization_delta_check_failed')
    assert(controller.status().lastCheckedAt)
    await until(() => !!controller.status().nextAutomaticAt)
    assert(!JSON.stringify(controller.status()).includes('private fixture evidence'))
    fail = false
    await until(() => calls === 1)
    assert.equal(controller.status().lastAutomaticError, undefined)
  } finally { await controller.stop(); scope.close() }
})


test('idle and cooldown reconciliation survives an unchanged preflight without a fresh hint',async()=>{
  const scope=createProjectScope('fixture')
  let eligible=false,checks=0,calls=0
  const controller=new OrganizationController({scope,changed(){},debounceMs:1,retryMs:5,
    hasDelta:async()=>{checks++;return eligible},organize:async()=>{calls++;eligible=false}})
  try{
    controller.start()
    await until(()=>checks>=2)
    assert.equal(calls,0,'cheap recovery checks never call an empty model')
    eligible=true // source became idle or cooldown expired, with no second hint
    await until(()=>calls===1)
    assert(controller.status().nextAutomaticAt || checks>2)
    controller.update(false)
    const stoppedAt=checks
    await sleep(20)
    assert.equal(checks,stoppedAt,'disable stops periodic admission checks')
  }finally{await controller.stop();scope.close()}
})

// Exercise the production publisher contract, including several empty retry cycles.
test('empty automatic checks publish organization status only, never sessions', async () => {
  const { RealtimeHub } = await import('../realtime/hub.ts')
  const hub = new RealtimeHub()
  const publisher = hub.registerProject('fixture')
  const scope = createProjectScope('fixture')
  const live = subscribeHub(hub, [{ kind: 'sessions', projectId: 'fixture' }, { kind: 'resources', projectId: 'fixture' }])
  const events = live.frames
  let checks = 0, executions = 0
  const controller = new OrganizationController({ scope, debounceMs: 1, retryMs: 5,
    hasDelta: async () => { checks++; return false },
    organize: async () => { executions++ },
    changed: () => publisher.invalidateResource?.('organization'),
  })
  try {
    controller.start()
    await until(() => checks >= 4 && events.length >= 4)
    assert.equal(executions, 0)
    assert(controller.status().lastCheckedAt)
    assert(controller.status().nextAutomaticAt)
    assert(events.length >= 4)
    for (const event of events) {
      assert.equal(event.topic.kind, 'resources')
      assert.deepEqual(event.payload, { event: 'invalidate', resource: 'organization' })
    }
  } finally {
    await controller.stop(); live.close()
    publisher.close(); hub.close(); scope.close()
  }
})


test('production deadlines: quiet, bounded burst, idle, busy, backlog and manual reconciliation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const scope = createProjectScope('fixture')
  let busy = 0, pending = 0, checks = 0
  const calls: string[] = []
  const controller = new OrganizationController({ scope, changed() {},
    preflight: () => ({ busy, cooling: 0 }),
    hasDelta: async () => { checks++; return pending > 0 && !busy },
    organize: async mode => { calls.push(mode); if (mode === 'delta') pending-- },
  })
  const advance = async (seconds: number) => {
    t.mock.timers.tick(seconds * 1000)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const next = () => (Date.parse(controller.status().nextAutomaticAt!) - Date.now()) / 1000
  try {
    controller.start()
    assert.equal(next(), 120)
    await advance(120)
    assert.equal(next(), 900)
    await advance(899)
    assert.equal(checks, 1)
    controller.notify()
    for (let i = 0; i < 9; i++) { await advance(60); controller.notify() }
    assert.equal(checks, 1)
    assert.equal(next(), 60)
    busy = 1; pending = 2
    await advance(60)
    assert.equal(checks, 2)
    assert.equal(next(), 60)
    assert.deepEqual(calls, [])
    busy = 0
    await advance(60); await advance(60); await advance(60)
    assert.deepEqual(calls, ['delta', 'delta'])
    assert.equal(next(), 900)
    await controller.organize(new AbortController().signal)
    assert.equal(next(), 60)
    pending++
    await advance(60)
    assert.deepEqual(calls, ['delta', 'delta', 'full', 'delta'])
  } finally { await controller.stop(); scope.close() }
})


test('disable and re-enable discard a preflight already in progress; real hints cannot bypass failure backoff', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const scope = createProjectScope('fixture')
  let calls = 0, checks = 0
  const gate = Promise.withResolvers<boolean>()
  const controller = new OrganizationController({ scope, changed() {},
    hasDelta: async () => ++checks === 1 ? gate.promise : true,
    organize: async () => { if (++calls <= 2) throw new Error('fixture') },
  })
  const advance = async (seconds: number) => {
    t.mock.timers.tick(seconds * 1000)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  try {
    controller.start()
    await advance(120)
    controller.update(false); controller.update(true)
    gate.resolve(true)
    await advance(0)
    assert.equal(calls, 0)
    await advance(120); await advance(120)
    assert.equal(calls, 2)
    controller.notify()
    await advance(120)
    assert.equal(calls, 2)
    await advance(120)
    assert.equal(calls, 3)
  } finally { await controller.stop(); scope.close() }
})

test('organizer outer emergency deadline allows extended progress and respects earlier parent cancellation', async t => {
  const scope = createProjectScope('deadline')
  const deadline = new AbortController(), parent = new AbortController()
  const timer = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const controller = new OrganizationController({ scope, changed() {}, organize: async (_mode, signal) => {
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  try {
    const run = controller.organize(parent.signal)
    assert.equal(timer.mock.calls[0].arguments[0], 30 * 60_000)
    parent.abort(new Error('parent cancelled'))
    await assert.rejects(run, /parent cancelled/)
    const retry = controller.organize(new AbortController().signal)
    deadline.abort(new Error('deadline'))
    await assert.rejects(retry, /deadline/)
  } finally { await controller.stop(); scope.close() }
})


for (const replay of ['safe', 'confirm'] as const) test(`durable ${replay} lane: no repeated host collisions, no lost failure or follow-up`, async t => withTempWorkspace(async home => {
  const status = replay === 'safe' ? 'retry' : 'blocked'
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const warnings = t.mock.method(console, 'warn', () => {})
  const info = t.mock.method(console, 'info', () => {})
  const scope = createProjectScope('fixture')
  const runtime = new WorkflowRuntime(home, 'fixture', { canUse: () => true, deliver: async () => { throw new Error('unexpected delivery') } })
  let checks = 0, signals = 0, executions = 0
  const controller = new OrganizationController({ scope, changed() {},
    pendingWorkflow: () => runtime.pending('internal:work-organizer')[0],
    hasDelta: async () => { checks++; return true },
    organize: (mode, signal) => runtime.signalHost('work-organizer', { id: `private-${++signals}`, data: { mode } }, replay, signal),
  })
  runtime.bindHost('work-organizer', { current: () => controller.status().enabled, execute: async () => {
    if (++executions === 1) throw new Error('private evidence')
  } })
  runtime.start()
  const advance = async (seconds: number) => {
    t.mock.timers.tick(seconds * 1000)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  try {
    controller.start()
    await advance(120)
    assert.equal(controller.status().lastAutomaticError, 'organization_execution_failed')
    const pending = runtime.pending('internal:work-organizer')[0]
    assert.equal(pending.status, status)
    // Demonstrate the old automatic path: a fresh observation fails before execute.
    await assert.rejects(runtime.signalHost('work-organizer', { id: 'another', data: {} }, 'safe'), /already pending/)
    await advance(120)
    for (let i = 0; i < 20; i++) await advance(60)
    assert.deepEqual([checks, signals, executions], [1, 1, 1])
    assert.equal(controller.status().lastAutomaticError, 'organization_execution_failed')
    assert.equal(warnings.mock.calls.length, 1)
    assert.deepEqual(info.mock.calls.map(c => c.arguments), [[`[organization] automatic delta deferred; workflow=${status}`]])
    assert(!JSON.stringify(warnings.mock.calls.map(c => c.arguments)).includes('private'))
    if (status === 'blocked') {
      await runtime.drain()
      assert.equal(executions, 1)
      assert.throws(() => runtime.manage(pending.id, 'retry'), /acknowledgeReplay/)
      runtime.manage(pending.id, 'retry', true)
    }
    await runtime.drain()
    assert.equal(executions, 2)
    await advance(60)
    assert.deepEqual([checks, signals, executions], [2, 2, 3])
    assert.equal(controller.status().lastAutomaticError, undefined)
  } finally { await controller.stop(); await runtime.stop(); scope.close() }
}))

test('pending lane appearing during preflight blocks only its own project and cannot inject diagnostic text', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const info = t.mock.method(console, 'info', () => {})
  const scopes = [createProjectScope('first'), createProjectScope('second')]
  const calls = [0, 0]
  let pending: { status: string } | undefined
  const controllers = scopes.map((scope, i) => new OrganizationController({ scope, changed() {},
    pendingWorkflow: () => i === 0 ? pending : undefined,
    hasDelta: async () => { if (!i) pending = { status: 'private' }; return true },
    organize: async () => { calls[i]++ },
  }))
  try {
    for (const controller of controllers) controller.start()
    t.mock.timers.tick(120_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [0, 1])
    assert.equal(controllers[0].status().lastAutomaticError, undefined)
    assert.deepEqual(info.mock.calls.map(c => c.arguments), [['[organization] automatic delta deferred; workflow=active']])
  } finally {
    await Promise.all(controllers.map(controller => controller.stop()))
    for (const scope of scopes) scope.close()
  }
})
