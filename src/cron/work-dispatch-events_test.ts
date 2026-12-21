import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { WorkRecord } from '../initiatives/work-contract.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { WORK_DISPATCH_AUTOMATION as template } from './defaults.ts'
import { ScheduleActivityIndex } from './schedule-activity.ts'
import { TestCronService } from './testing.ts'
import { WORK_DISPATCH_DEFAULT_KEY as key, WORK_DISPATCH_ID as id } from './work-dispatch-contract.ts'
import { dispatchRelevant, WorkDispatchEvents } from './work-dispatch-events.ts'

const work = { revision: 1, status: 'in_progress', assignee: null } as WorkRecord

test('only dispatch-relevant changes wake; a sustained burst cannot starve checks', t => {
  assert.equal(dispatchRelevant(work), true)
  assert.equal(dispatchRelevant({ ...work, summary: 'progress' }, work), false)
  assert.equal(dispatchRelevant({ ...work, revision: 2 }, work), true)
  const assigned = { ...work, assignee: 'fixture' }
  assert.equal(dispatchRelevant(assigned, work), false)
  assert.equal(dispatchRelevant(work, assigned), true)
  assert.equal(dispatchRelevant({ ...assigned, status: 'done' }, assigned), true)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  let wakes = 0
  const events = new WorkDispatchEvents(() => false, () => { wakes++ })
  for (let i = 0; i < 10; i++) {
    events.request()
    assert.equal(wakes, 0)
    t.mock.timers.tick(1000)
  }
  assert.equal(wakes, 1)
})

test('synthetic Work notifications coalesce through Workflow and respect lifecycle and trigger accounting', async t => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const db = new DatabaseSync(':memory:')
    const index = new ScheduleActivityIndex(db)
    cron.setActivityIndex(index)
    let calls = 0
    cron.setHandler(async () => {
      calls++
      if (calls === 2) for (let i = 0; i < 5; i++) cron.notifyWorkDispatch(work)
    })
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms)
      while (cron.isRunning(id)) await new Promise(resolve => setImmediate(resolve))
    }
    try {
      await cron.start()
      await cron.ensureDefaultJob(key, template)
      cron.notifyWorkDispatch(work)
      await cron.runAutomaticWork('startup')
      await tick(3000)
      assert.equal(calls, 0)
      await cron.setJobEnabled(id, true)
      await cron.runAutomaticWork('startup')
      cron.notifyWorkDispatch(work)
      await tick(1000)
      cron.notifyWorkDispatch(work)
      await tick(1999)
      assert.equal(calls, 1)
      await tick(1)
      assert.equal(calls, 2)
      await tick(2000)
      assert.equal(calls, 3)
      await tick(now + 600_000 - Date.now())
      assert.equal(calls, 4)
      assert.deepEqual(index.summary(id, now, Date.now() + 1)?.triggers, { startup: 1, event: 2, fallback: 1, unclassified: 0 })
      cron.notifyWorkDispatch(work)
      assert.equal(await cron.cancelRun(id), true)
      await tick(3000)
      cron.notifyWorkDispatch(work)
      await cron.setJobEnabled(id, false)
      await cron.setJobEnabled(id, true)
      await tick(3000)
      cron.workflow.manage(`schedule:${id}`, 'pause')
      cron.notifyWorkDispatch(work)
      await tick(3000)
      assert.equal(calls, 4)
      cron.workflow.manage(`schedule:${id}`, 'resume')
      cron.notifyWorkDispatch(work)
    } finally { await cron.stop(); db.close() }
    await tick(3000)
    assert.equal(calls, 4)
  })
})

test('upgrade legacy default once, without rewriting custom schedules, policies or enablement', async () => {
  for (const [schedule, customPolicy, expected] of [['every 60s', false, 'every 10m'], ['every 60s', true, 'every 60s'], ['every 5m', false, 'every 5m']] as const) {
    await withTempWorkspace(async dir => {
      const legacy = new TestCronService(dir)
      try {
        await legacy.start()
        await legacy.ensureDefaultJob(key, { ...template, schedule, enabled: true,
          ...(customPolicy && { program: { ...template.program!, maxConcurrent: 1 } }) })
      } finally { await legacy.stop() }
      const restored = new TestCronService(dir)
      try {
        await restored.start()
        const job = restored.listJobs().find(job => job.id === id)!
        assert.equal(job.enabled, true)
        assert.equal(job.schedule, expected)
        await restored.configureProgram(id, template.program!, 'every 60s')
      } finally { await restored.stop() }
      const explicit = new TestCronService(dir)
      try {
        await explicit.start()
        assert.equal(explicit.listJobs().find(job => job.id === id)?.schedule, 'every 60s')
      } finally { await explicit.stop() }
    })
  }
})

test('recover an interrupted installation of the disabled legacy Work template', async () => withTempWorkspace(async dir => {
  const cron = new TestCronService(dir)
  try {
    await cron.start()
    const job = { ...template, schedule: 'every 60s', id, createdAt: new Date().toISOString() }
    cron.workflow.define({ id: `schedule:${id}`, name: template.name, revision: 1, enabled: true,
      source: { kind: 'schedule', id }, nodes: [{ kind: 'schedule-action', action: 'program', job, replay: 'safe' }] })
    await cron.ensureDefaultJob(key, template)
    const installed = cron.listJobs().find(item => item.id === id)!
    assert.equal(installed.schedule, 'every 10m')
    assert.equal(installed.enabled, false)
    assert.equal(installed.createdAt, job.createdAt)
  } finally { await cron.stop() }
}))

test('a saved one-minute schedule keeps cheap checks but coalesces only proven idle fallback Workflows', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-01-01T00:00:00Z') })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    let calls = 0, idle: boolean | undefined = true
    cron.setHandler(async () => { calls++ })
    cron.setWorkIdleCheck(() => { if (idle === undefined) throw new Error('unknown'); return idle })
    const tick = async (ms = 60_000) => {
      t.mock.timers.tick(ms)
      while (cron.isRunning(id)) await new Promise(resolve => setImmediate(resolve))
    }
    try {
      await cron.start()
      await cron.ensureDefaultJob(key, { ...template, agentType: 'general', schedule: 'every 60s', enabled: true })
      await cron.runAutomaticWork('startup')
      for (let i = 0; i < 9; i++) await tick()
      assert.equal(calls, 1)
      assert.equal(cron.workIdleStatus()?.skipped, 9)
      await tick()
      assert.equal(calls, 2)
      idle = false
      await tick()
      assert.equal(calls, 3)
      idle = undefined
      await tick()
      assert.equal(calls, 4)
      idle = true
      await cron.runNow(id)
      cron.notifyWorkDispatch(work)
      await tick(2000)
      assert.equal(calls, 6)
      assert.equal(cron.listJobs().find(j => j.id === id)?.schedule, 'every 60s')
      await cron.setJobEnabled(id, false)
      await tick()
      assert.equal(calls, 6)
      assert.equal(cron.workIdleStatus()?.skipped, 9)
    } finally { await cron.stop() }
  })
})
