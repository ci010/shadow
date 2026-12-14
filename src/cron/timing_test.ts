import assert from 'node:assert/strict'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { TestCronService } from './testing.ts'
import { parseStoredCronJobs, type CronJobDef } from './service.ts'
import { startTimer, timing } from './timing.ts'

const intervalAnchor = '2026-09-10T00:07:42.123Z'
const now = Date.parse(intervalAnchor)
const fresh = { session: 'fresh' as const, task: 'fixture' }

test('anchored user intervals and UTC field steps retain distinct phases through edits, pause and restart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir, 'Asia/Kathmandu')
    const reloaded = new TestCronService(dir, 'Asia/Kathmandu')
    try {
      const def = { ...fresh, schedule: 'every 45m' }
      const legacy = cron.addJob(def)
      const id = cron.addJob({ ...def, intervalAnchor })
      assert.deepEqual(cron.schedulePreview(id), { kind: 'interval', nextRuns: [
        '2026-09-10T00:52:42.123Z', '2026-09-10T01:37:42.123Z', '2026-09-10T02:22:42.123Z',
      ] })
      const aligned = { kind: 'legacy-aligned', timezone: 'UTC', nextRuns: [
        '2026-09-10T00:45:00.000Z', '2026-09-10T01:00:00.000Z', '2026-09-10T01:45:00.000Z',
      ] }
      assert.deepEqual(cron.schedulePreview(legacy), aligned)
      await cron.updateJob(legacy, { ...def, intervalAnchor })
      await cron.updateJob(id, { ...def, task: 'edited', model: 'fixture', reasoningEffort: 'high' })
      await cron.setJobEnabled(id, false)
      assert.deepEqual(cron.schedulePreview(id).nextRuns, [])
      assert.equal(cron.nextJobRun(id), null)
      await cron.stop()
      await reloaded.start()
      assert.deepEqual(reloaded.schedulePreview(legacy), aligned)
      assert.deepEqual(reloaded.schedulePreview(id).nextRuns, [])
      t.mock.timers.setTime(now + 90 * 60_000)
      await reloaded.setJobEnabled(id, true)
      assert.equal(reloaded.nextJobRun(id), '2026-09-10T02:22:42.123Z')
      assert.equal(reloaded.listJobs().find(j => j.id === id)?.model, 'fixture')
      await reloaded.updateJob(id, { ...fresh, schedule: 'every 90m', intervalAnchor })
      assert.equal(reloaded.nextJobRun(id), '2026-09-10T03:07:42.123Z')
    } finally { await cron.stop(); await reloaded.stop() }
  })
})

test('calendar previews use the live global or per-job timezone across DST; one-shot previews stop at one', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-03-07T00:00:00Z') })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir, 'Asia/Shanghai')
    try {
      const def = { ...fresh, schedule: '0 9 * * *' }
      const global = cron.addJob({ ...def, deleteAfterRun: true })
      const override = cron.addJob({ ...def, timezone: 'America/New_York' })
      assert.deepEqual(cron.schedulePreview(global), { kind: 'cron', timezone: 'Asia/Shanghai', nextRuns: ['2026-03-07T01:00:00.000Z'] })
      assert.deepEqual(cron.schedulePreview(override), { kind: 'cron', timezone: 'America/New_York', nextRuns: [
        '2026-03-07T14:00:00.000Z', '2026-03-08T13:00:00.000Z', '2026-03-09T13:00:00.000Z',
      ] })
      assert.equal(cron.nextJobRun(override), cron.schedulePreview(override).nextRuns[0])
    } finally { await cron.stop() }
  })
})

test('invalid timing and inference metadata fail before add, replacement or stored job acceptance', async () => {
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    try {
      const def = { ...fresh, schedule: '0 9 * * *' }
      const id = cron.addJob(def)
      const before = cron.listJobs()
      for (const patch of [
        { timezone: 123 }, { timezone: '+01:00' }, { timezone: 'Invalid/Zone' }, { intervalAnchor },
        { schedule: 'every 45m', timezone: 'UTC' }, { schedule: 'every 1m', intervalAnchor: '2026' },
        { schedule: 'every 0s', intervalAnchor }, { schedule: 'every 99999999999999h', intervalAnchor },
        { model: 8 }, { model: '  ' }, { reasoningEffort: 'bad' },
        { session: 'existing', target: { sessionId: 'web:test' }, model: 'model' },
        { session: 'existing', target: { sessionId: 'web:test' }, reasoningEffort: 'medium' },
      ]) {
        const bad = { ...def, ...patch } as CronJobDef
        assert.throws(() => cron.addJob(bad))
        await assert.rejects(cron.updateJob(id, bad))
        assert.throws(() => parseStoredCronJobs({ version: 1, ownershipVersion: 2, jobs: [{ ...bad, id, createdAt: intervalAnchor }] }))
      }
      await assert.rejects(cron.updateJob(id, { ...def, schedule: 'invalid' }))
      assert.deepEqual(cron.listJobs(), before)
      assert.ok(cron.nextJobRun(id))
    } finally { await cron.stop() }
  })
})

test('elapsed timer fires once after sleep, skips overlap and cancels on pause, remove and stop', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let calls = 0
    cron.setHandler(async () => { calls++; entered.resolve(); await release.promise })
    try {
      const def = { ...fresh, schedule: 'every 1s', intervalAnchor }
      const id = cron.addJob(def)
      await cron.flush()
      t.mock.timers.tick(5500)
      await entered.promise
      assert.equal(cron.nextJobRun(id), new Date(now + 6000).toISOString())
      t.mock.timers.tick(500)
      assert.equal(calls, 1)
      release.resolve()
      await cron.runNow(id) // join the existing admission
      await cron.setJobEnabled(id, false)
      t.mock.timers.tick(1000)
      assert.equal(cron.isRunning(id), false)
      await cron.setJobEnabled(id, true)
      t.mock.timers.tick(1000)
      assert.equal(cron.isRunning(id), true)
      await cron.runNow(id)
      assert.equal(calls, 2)
      cron.removeJob(id)
      t.mock.timers.tick(1000)
      assert.equal(cron.isRunning(id), false)
      cron.addJob(def)
      await cron.stop()
      t.mock.timers.tick(1000)
      assert.equal(calls, 2)
    } finally { release.resolve(); await cron.stop() }
  })
})

test('elapsed intervals longer than the Node timer limit wait through chunks', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  let ticks = 0
  const timer = startTimer(timing({ schedule: 'every 720h', intervalAnchor }, 'UTC'), async () => { ticks++ })
  t.mock.timers.tick(2_147_483_647)
  assert.equal(ticks, 0)
  t.mock.timers.tick(720 * 3_600_000 - 2_147_483_647)
  assert.equal(ticks, 1)
  timer.stop()
  t.mock.timers.tick(720 * 3_600_000)
  assert.equal(ticks, 1)
})

test('impossible calendar dates fail before creating or replacing a schedule', async () => {
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    try {
      const impossible = { ...fresh, schedule: '0 9 31 2 *' }
      assert.throws(() => cron.addJob(impossible), /no future run/)
      assert.deepEqual(cron.listJobs(), [])
      const id = cron.addJob({ ...fresh, schedule: '0 9 1 2 *' })
      const before = cron.listJobs()
      await assert.rejects(cron.updateJob(id, impossible), /no future run/)
      assert.deepEqual(cron.listJobs(), before)
      assert.ok(cron.nextJobRun(id))
    } finally { await cron.stop() }
  })
})

test('an in-flight one-shot cannot remove a replacement; enablement alone does not change identity', async () => {
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const calls: string[] = []
    cron.setHandler(async job => { calls.push(job.task!); entered.resolve(); await release.promise })
    try {
      const def = { ...fresh, schedule: 'every 90m', intervalAnchor: new Date().toISOString(), deleteAfterRun: true }
      const id = cron.addJob(def)
      const running = cron.runNow(id)
      await entered.promise
      await cron.updateJob(id, { ...def, task: 'replacement' })
      release.resolve()
      await running
      assert.equal(cron.listJobs()[0]?.task, 'replacement')
      assert.ok(cron.nextJobRun(id))
      cron.setHandler(async job => {
        calls.push(job.task!)
        await cron.setJobEnabled(id, false)
      })
      await cron.runNow(id)
      assert.deepEqual(calls, ['fixture', 'replacement'])
      assert.deepEqual(cron.listJobs(), [])
    } finally { release.resolve(); await cron.stop() }
  })
})
