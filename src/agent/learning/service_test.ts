import assert from 'node:assert/strict'
import test from 'node:test'
import { Bus } from '../../bus/bus.ts'
import { createProjectScope } from '../../projects/scope.ts'
import { LearningService } from './service.ts'
import type { SessionInput } from '../../sessions/input.ts'
import { TestCronService as CronService } from '../../cron/testing.ts'
import { LearningLedger } from './ledger.ts'
import { LearningRunError } from './pipelines.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'

const config = { reflectIntervalMs: 10, encapsulateIntervalMs: 20, soulIntervalMs: 30 }
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const input: SessionInput = {
  kind: 'message', id: 'same-input', timestamp: '2026-09-15T00:00:00Z',
  content: 'same-content', policy: 'queue', source: { kind: 'session', sessionId: 'same-source' },
}

test('domain-local pending work feeds the existing scheduler without sharing Project cursors', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  await withTempWorkspace(async workspace => {
    const scope = createProjectScope('a')
    const bus = new Bus()
    const ledger = new LearningLedger(workspace, 'a')
    const logs = t.mock.method(ledger, 'logsFor')
    let downstream = 2
    let runs = 0
    const service = new LearningService(bus, scope, {
      async reflector() { assert.fail('no scheduled private scan') },
      async encapsulator() { downstream--; runs++; return false },
      async soulReflector() { return false },
    }, config, new CronService(workspace, 'UTC', scope), () => false, ledger, {
      pending: pipeline => pipeline === 'encapsulator' && downstream > 0,
    })
    try {
      await assert.rejects(service.trigger('reflector'), /retired/)
      assert.equal(service.status().pipelines.encapsulator.pending, true)
      t.mock.timers.tick(20); await tick()
      assert.equal(runs, 1)
      assert.equal(service.status().pipelines.encapsulator.pending, true)
      t.mock.timers.tick(20); await tick()
      assert.equal(runs, 2)
      assert.equal(service.status().pipelines.encapsulator.pending, false)
      assert.equal(logs.mock.calls.some(call => call.arguments[0] === 'encapsulator'), false)
    } finally { await service.stop(); scope.close() }
  })
})

test('reflection is Project-local, gated by recovery and preferences, and never polls or scans on activity', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scope = createProjectScope('a')
  const bus = new Bus()
  const cron = new CronService('.', 'UTC', scope)
  let scans = 0
  const service = new LearningService(bus, scope, {
    async reflector() { scans++ }, async encapsulator() {}, async soulReflector() {},
  }, config, cron, () => { scans++; return false }, undefined, { deferStart: true })
  try {
    assert.equal(service.contextReflectionEnabled(), false)
    service.start()
    assert.equal(service.contextReflectionEnabled(), true)
    for (const sessionId of ['same', 'sleep:same', 'heartbeat:same']) bus.emit('session.input.accepted', { sessionId, input })
    service.update({ ...config, reflectIntervalMs: 15 })
    t.mock.timers.tick(100); await tick()
    assert.equal(scans, 0)
    assert.equal(service.status().pipelines.reflector.pending, false)
    assert.deepEqual(cron.listJobs().map(job => job.name), ['Dreaming', 'Soul reflection'])
    assert.equal(cron.workflow.inspectDefinition('schedule:learning:reflector'), undefined)
    await assert.rejects(cron.runNow('learning:reflector'), /Unknown/)
    await assert.rejects(service.trigger('reflector'), /retired/)
    service.update({ ...config, enabled: false })
    assert.equal(service.contextReflectionEnabled(), false)
    service.update({ ...config, pipelines: { reflector: false } })
    assert.equal(service.contextReflectionEnabled(), false)
    service.update(config)
    assert.equal(service.contextReflectionEnabled(), true)
  } finally { await service.stop(); await cron.stop(); scope.close() }
  assert.equal(service.contextReflectionEnabled(), false)
})

test('learning disable and stop abort and drain dispatch without claiming agent completion', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scope = createProjectScope('a')
  const bus = new Bus()
  const entered = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const service = new LearningService(bus, scope, {
    async encapsulator(signal) { entered.resolve(signal); await release.promise },
    async reflector() {}, async soulReflector() {},
  }, config, new CronService('.', 'UTC', scope))
  service.update(config)
  t.mock.timers.tick(20)
  const signal = await entered.promise
  assert.equal(service.status().pipelines.encapsulator.dispatching, true)
  service.update({ ...config, enabled: false })
  assert.equal(signal.aborted, true)
  let stopped = false
  const stopping = service.stop().then(() => { stopped = true })
  await tick()
  assert.equal(stopped, false)
  release.resolve()
  await stopping
  assert.equal(service.status().pipelines.encapsulator.dispatching, false)
  assert.equal(service.status().pipelines.encapsulator.lastDispatchedAt, undefined)
  assert.equal(service.status().stopped, true)
  scope.close()
})

test('learning failed dispatch records an error and retains only its own retry buffer', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  t.mock.method(console, 'error', () => {})
  const scope = createProjectScope('a')
  const bus = new Bus()
  const service = new LearningService(bus, scope, {
    async encapsulator() { throw new Error('fixture dispatch failure') },
    async reflector() {}, async soulReflector() {},
  }, config, new CronService('.', 'UTC', scope))
  try {
    service.update(config)
    t.mock.timers.tick(20)
    await tick()
    const status = service.status().pipelines.encapsulator
    assert.equal(status.lastError, 'fixture dispatch failure')
    assert.equal(status.pending, true)
    assert.equal(status.lastDispatchedAt, undefined)
    assert.throws(() => service.update({ ...config, reflectIntervalMs: 0 }), /positive timer interval/)
  } finally {
    await service.stop()
    scope.close()
  }
})

test('learning ignores activity and does not report a no-op watermark check as a dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scope = createProjectScope('a')
  const bus = new Bus()
  let checks = 0
  const service = new LearningService(bus, scope, {
    async encapsulator() { checks++; return false },
    async reflector() {}, async soulReflector() {},
  }, config, new CronService('.', 'UTC', scope))
  try {
    for (const sessionId of ['sleep:same', 'heartbeat:same']) bus.emit('session.input.accepted', { sessionId, input })
    t.mock.timers.tick(20)
    await tick()
    assert.equal(checks, 0)
    service.update(config)
    t.mock.timers.tick(20)
    await tick()
    assert.equal(checks, 1)
    assert(service.status().pipelines.encapsulator.lastCheckedAt)
    assert.equal(service.status().pipelines.encapsulator.lastDispatchedAt, undefined)
    assert.equal(service.status().pipelines.encapsulator.pending, false)
  } finally {
    await service.stop()
    scope.close()
  }
})

test('legacy paused state recovers and enabled ticks keep scanning even after false or failure', async t => {
  t.mock.method(console, 'error', () => {})
  await withTempWorkspace(async workspace => {
    const scope = createProjectScope('a')
    const ledger = new LearningLedger(workspace, 'a')
    ledger.setRetry('encapsulator', { attempts: 3, paused: 'old permanent pause', notBefore: Date.now() + 3_600_000 })
    const cron = new CronService(workspace, 'UTC', scope)
    let calls = 0
    const service = new LearningService(new Bus(), scope, {
      async encapsulator() { calls++; if (calls === 1) throw new LearningRunError('model_not_supported', false); return false },
      async reflector() { return false }, async soulReflector() { return false },
    }, config, cron, undefined, new LearningLedger(workspace, 'a'), { deferStart: true })
    try {
      assert.equal(cron.listJobs().length, 0)
      await assert.rejects(service.trigger('encapsulator'), /recovery/)
      service.start()
      assert.equal(service.status().pipelines.encapsulator.paused, undefined)
      for (let i = 0; i < 4; i++) await cron.runNow('learning:encapsulator')
      assert.equal(calls, 4)
      assert.equal(service.status().pipelines.encapsulator.paused, undefined)
      service.update({ ...config, enabled: false })
      await cron.runNow('learning:encapsulator')
      assert.equal(calls, 4)
    } finally { await service.stop(); scope.close() }
  })
})

test('per-item automatic preferences are independent, survive the master switch, and retain manual override', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const scope = createProjectScope('preferences')
  const cron = new CronService('.', 'UTC', scope)
  const calls: string[] = []
  const service = new LearningService(new Bus(), scope, {
    async reflector() { calls.push('reflector'); return true },
    async encapsulator() { calls.push('encapsulator'); return true },
    async soulReflector() { calls.push('soulReflector'); return true },
  }, config, cron)
  const preferences = { ...config, pipelines: { reflector: false } }
  try {
    service.update(config)
    service.update(preferences)
    t.mock.timers.tick(30); await tick()
    assert.deepEqual(calls, ['encapsulator', 'soulReflector'])
    service.update({ ...preferences, enabled: false })
    t.mock.timers.tick(60); await tick()
    assert.equal(calls.length, 2)
    service.update({ ...preferences, enabled: true })
    assert.equal(service.contextReflectionEnabled(), false)
    t.mock.timers.tick(30); await tick()
    assert.deepEqual(calls, ['encapsulator', 'soulReflector', 'encapsulator', 'soulReflector'])
    service.update({ ...preferences, pipelines: { reflector: true } })
    assert.equal(service.contextReflectionEnabled(), true)
    service.update({ ...preferences, enabled: false })
    await service.trigger('encapsulator')
    assert.equal(calls.at(-1), 'encapsulator')
  } finally { await service.stop(); await cron.stop(); scope.close() }
})
