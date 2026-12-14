import assert from 'node:assert/strict'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { TestCronService } from './testing.ts'

const now = Date.parse('2030-05-01T00:00:00Z')
const def = { session: 'fresh' as const, task: 'fixture', schedule: 'at 2030-05-01T08:00:01+08:00', deleteAfterRun: true }
const expected = { kind: 'once', nextRuns: ['2030-05-01T00:00:01.000Z'] }
const signal = new AbortController().signal

test('prospective previews validate without arming or persisting; missed instants stay inert across restart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir, 'America/New_York')
    try {
      const before = cron.workflow.inspect()
      assert.deepEqual(cron.previewSchedule(def), expected)
      assert.equal(cron.previewSchedule({ ...def, schedule: '0 9 * * *' }).nextRuns[0], '2030-05-01T13:00:00.000Z')
      assert.deepEqual(cron.previewSchedule({ ...def, schedule: 'every 2s', intervalAnchor: new Date(now).toISOString() }),
        { kind: 'interval', nextRuns: ['2030-05-01T00:00:02.000Z'] })
      assert.deepEqual(cron.workflow.inspect(), before)
      assert.deepEqual(cron.listJobs(), [])
      const id = cron.addJob(def)
      for (const patch of [
        { deleteAfterRun: false }, { timezone: 'UTC' }, { intervalAnchor: new Date(now).toISOString() },
        { schedule: 'at 2030-05-01T00:00:00Z' }, { schedule: 'at 2030-04-30T23:00:00Z' },
        { schedule: 'at 2030-05-01T00:00:01' }, { schedule: 'at 2030-05-01T00:00:01+25:00' },
        { schedule: 'at 2031-02-29T12:00:00Z' },
      ]) {
        const bad = { ...def, ...patch }
        assert.throws(() => cron.previewSchedule(bad))
        assert.throws(() => cron.addJob(bad))
        await assert.rejects(cron.updateJob(id, bad))
      }
      assert.deepEqual(cron.schedulePreview(id), expected)
      await cron.stop()
      t.mock.timers.tick(2000)
      const next = new TestCronService(dir)
      try {
        await next.start()
        await next.setJobEnabled(id, false)
        await next.setJobEnabled(id, true)
        t.mock.timers.tick(1000)
        assert.equal(next.nextJobRun(id), null)
        assert.equal(next.isRunning(id), false)
        assert.deepEqual(next.workflow.inspectRuns(`schedule:${id}`), [])
      } finally { await next.stop() }
    } finally { await cron.stop() }
  })
})

test('trials admit without waiting, execute real actions and cannot steal a one-time tick', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const seen: boolean[] = []
    cron.setHandler(async (_, _signal, context) => {
      seen.push(context!.trial)
      if (context!.trial) { started.resolve(); await release.promise }
      return { sessionId: 'web:fixture', execution: 'completed', notification: { status: context!.trial ? 'skipped' : 'delivered' } }
    })
    try {
      const id = cron.addJob(def)
      const source = new AbortController()
      const receipt = await cron.triggerUserJob(id, source.signal, true)
      assert.equal(receipt.status, 'queued')
      source.abort()
      await started.promise
      await assert.rejects(cron.triggerUserJob(id, signal, false), /busy/)
      assert.deepEqual(cron.schedulePreview(id), expected)
      cron.setOnChanged(reason => {
        if (reason === 'execution' && !cron.isRunning(id) && seen.length === 2) finished.resolve()
      })
      t.mock.timers.tick(1000)
      release.resolve()
      await finished.promise
      assert.deepEqual(seen, [true, false])
      const runs = cron.workflow.inspectRuns(`schedule:${id}`)
      assert.deepEqual(runs.find(run => run.id === receipt.runId)?.output,
        { sessionId: 'web:fixture', execution: 'completed', notification: { status: 'skipped' } })
      assert.deepEqual(cron.listJobs(), [])
    } finally { release.resolve(); await cron.stop() }
  })
})

test('guards reject unsafe admissions; durable trial survives explicit retry and real manual run consumes once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const id = cron.addJob(def)
    const workflow = `schedule:${id}`
    cron.setHandler(async () => { throw new Error('uncertain effect') })
    try {
      const system = cron.addJob(def, 'default:fixture')
      await assert.rejects(cron.triggerUserJob(system, signal, true), /Only user/)
      await cron.setJobEnabled(id, false)
      await assert.rejects(cron.triggerUserJob(id, signal, false), /paused/)
      await cron.setJobEnabled(id, true)
      cron.workflow.manage(workflow, 'pause')
      await assert.rejects(cron.triggerUserJob(id, signal, true), /paused/)
      cron.workflow.manage(workflow, 'resume')
      await assert.rejects(cron.triggerUserJob(id, AbortSignal.abort(), false))
      assert.deepEqual(cron.workflow.inspectRuns(workflow), [])
      const failed = await cron.triggerUserJob(id, signal, true)
      await cron.workflow.drain(workflow)
      assert.equal(cron.workflow.inspectRuns(workflow)[0].status, 'blocked')
      await cron.stop()
      const next = new TestCronService(dir)
      const seen: boolean[] = []
      next.setHandler(async (_, _signal, context) => { seen.push(context!.trial) })
      try {
        await next.start()
        await assert.rejects(next.triggerUserJob(id, signal, false), /blocked/)
        await next.workflow.drain(workflow)
        assert.deepEqual(seen, [])
        assert.throws(() => next.workflow.manage(failed.runId, 'retry'), /acknowledgeReplay/)
        next.workflow.manage(failed.runId, 'retry', true)
        await next.workflow.drain(workflow)
        assert.deepEqual(seen, [true])
        assert.deepEqual(next.schedulePreview(id), expected)
        const real = await next.triggerUserJob(id, signal, false)
        await next.workflow.drain(workflow)
        assert.deepEqual(seen, [true, false])
        assert.equal(next.nextJobRun(id), null)
        const runs = next.workflow.inspectRuns(workflow)
        assert.equal(runs.find(run => run.id === real.runId)?.status, 'completed')
        assert.deepEqual(runs.map(run => (run.observation.data as { trigger: string }).trigger).sort(), ['manual', 'trial'])
        assert.ok(!next.listJobs().some(job => job.id === id))
      } finally { await next.stop() }
    } finally { await cron.stop() }
  })
})

test('independent fresh jobs do not pin their origin; a trial does not shift the elapsed interval', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const originSessionId = 'web:origin'
    const interval = { session: 'fresh' as const, task: 'fixture', originSessionId, schedule: 'every 10m', intervalAnchor: new Date(now).toISOString() }
    const id = cron.addJob({ ...interval, ownerProjectId: 'fixture', independent: true })
    const before = cron.schedulePreview(id)
    let pinned: boolean | undefined
    cron.setHandler(async () => { pinned = cron.hasSessionJob(originSessionId) })
    try {
      t.mock.timers.tick(60_000)
      await cron.triggerUserJob(id, signal, true)
      await cron.workflow.drain(`schedule:${id}`)
      assert.equal(pinned, false)
      assert.deepEqual(cron.schedulePreview(id), before)
      cron.addJob(interval)
      assert.equal(cron.hasSessionJob(originSessionId), true)
    } finally { await cron.stop() }
  })
})

test('failed trial spanning a one-time deadline leaves a durable tick behind it until explicit cancellation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const seen: boolean[] = []
    cron.setHandler(async (_, _signal, context) => {
      seen.push(context!.trial)
      entered.resolve()
      await release.promise
      throw new Error('uncertain trial')
    })
    try {
      const id = cron.addJob(def)
      const workflow = `schedule:${id}`
      const receipt = await cron.triggerUserJob(id, signal, true)
      await entered.promise
      t.mock.timers.tick(1000)
      assert.deepEqual(cron.workflow.pending(workflow).map(run => run.status), ['running', 'queued'])
      release.resolve()
      await cron.workflow.settle([workflow])
      await cron.stop()
      const next = new TestCronService(dir)
      next.setHandler(async (_, _signal, context) => { seen.push(context!.trial) })
      try {
        await next.start()
        await next.workflow.drain(workflow)
        assert.deepEqual(seen, [true])
        assert.deepEqual(next.workflow.pending(workflow).map(run => run.status), ['blocked', 'queued'])
        assert.throws(() => next.workflow.manage(receipt.runId, 'retry'), /acknowledgeReplay/)
        next.workflow.manage(receipt.runId, 'cancel')
        await next.workflow.drain(workflow)
        assert.deepEqual(seen, [true, false])
        assert.deepEqual(next.listJobs(), [])
        assert.deepEqual(next.workflow.inspectRuns(workflow).map(r => r.status).sort(), ['cancelled', 'completed'])
      } finally { await next.stop() }
    } finally { release.resolve(); await cron.stop() }
  })
})

test('overdue recurring ticks coalesce behind a failed trial and never bypass a non-trial blocker', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const seen: boolean[] = []
    cron.setHandler(async (_, _signal, context) => {
      seen.push(context!.trial)
      throw new Error('uncertain action')
    })
    try {
      const id = cron.addJob({ ...def, deleteAfterRun: false, schedule: 'every 1s', intervalAnchor: new Date(now).toISOString() })
      const workflow = `schedule:${id}`
      const trial = await cron.triggerUserJob(id, signal, true)
      await cron.workflow.settle([workflow])
      t.mock.timers.tick(1000)
      t.mock.timers.tick(1000)
      assert.deepEqual(cron.workflow.pending(workflow).map(r => r.status), ['blocked', 'queued'])
      assert.deepEqual(seen, [true])
      cron.workflow.manage(trial.runId, 'cancel')
      await cron.workflow.drain(workflow)
      assert.deepEqual(seen, [true, false])
      t.mock.timers.tick(1000)
      assert.deepEqual(cron.workflow.pending(workflow).map(r => r.status), ['blocked'])
      assert.equal(cron.nextJobRun(id), '2030-05-01T00:00:04.000Z')
    } finally { await cron.stop() }
  })
})
