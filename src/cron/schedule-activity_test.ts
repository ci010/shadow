import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { ScheduleActivityIndex } from './schedule-activity.ts'
import { TestCronService } from './testing.ts'
import { ScheduleExecutionFailure } from '../workflows/contracts.ts'
import { withTempWorkspace } from '../testing/workspace.ts'

const day = 86_400_000
const start = Date.parse('2026-12-15T23:59:59.000Z')
const iso = (time: number) => new Date(time).toISOString()

test('scheduler observations are scoped, retained on restart, and bounded independently of Workflow history', async () => {
  await withTempWorkspace(async root => {
    const file = join(root, 'stats.sqlite')
    let db = new DatabaseSync(file), now = start
    try {
      let index = new ScheduleActivityIndex(db, () => now)
      index.record('a', 'returned')
      index.record('b', 'failed')
      index.record('a', 'buffered')
      now += 1
      index.record('a', 'failed')
      assert.deepEqual(index.summary('a', start - 1, now), {
        since: iso(start), partial: true, attempts: 2, returned: 2, delivered: 0, buffered: 1, failed: 0, cancelled: 0, lastAt: iso(start),
      })
      db.close(); db = new DatabaseSync(file)
      index = new ScheduleActivityIndex(db, () => now)
      assert.deepEqual(index.summary('a', start, now + 1), {
        since: iso(start), partial: false, attempts: 3, returned: 2, delivered: 0, buffered: 1, failed: 1, cancelled: 0, lastAt: iso(now),
      })
      now += 32 * day
      index.record('a', 'cancelled')
      assert.equal(db.prepare('SELECT count(*) AS n FROM schedule_attempt').get()!.n, 1)
      assert.equal(index.summary('a', now - day, now + 1)?.cancelled, 1)
    } finally { db.close() }
  })
})

test('existing job records delivery, not completion of the target session; broken counters do not replay an action', async () => {
  await withTempWorkspace(async root => {
    const cron = new TestCronService(root)
    const db = new DatabaseSync(':memory:')
    const index = new ScheduleActivityIndex(db, () => start)
    cron.setActivityIndex(index)
    let count = 0
    cron.setHandler(async job => {
      count++
      if (job.id === 'interrupted') throw new ScheduleExecutionFailure({ execution: 'cancelled' }, new Error('private'))
      return { sessionId: 'web:private', execution: 'delivered' }
    })
    try {
      await cron.start()
      const options = { schedule: 'every 6h', session: 'existing' as const, target: { sessionId: 'web:private' }, task: 'private' }
      const jobId = cron.addJob(options, 'check')
      await cron.runNow(jobId)
      assert.equal(count, 1)
      const snapshot = index.summary(jobId, start, start + 1)
      assert.equal(snapshot?.delivered, 1)
      assert.equal(snapshot?.returned, 1)
      assert.equal(JSON.stringify(snapshot).includes('private'), false)
      cron.addJob(options, 'interrupted')
      await cron.runNow('interrupted')
      assert.equal(index.summary('interrupted', start, start + 1)?.cancelled, 1)
      assert.equal(cron.workflowStatus('interrupted').blocked, 1)
      db.exec('DROP TABLE schedule_attempt')
      await cron.runNow(jobId)
      assert.equal(count, 3)
      assert.equal(cron.workflowStatus(jobId).pending, 0)
      assert.equal(index.summary(jobId, start, start + 1), undefined)
    } finally { await cron.stop(); db.close() }
  })
})

test('legacy scheduler rows stay unclassified alongside new dispatch trigger counters', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE schedule_attempt (feature TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL);
      INSERT INTO schedule_attempt VALUES('work',1,'returned')`)
    const index = new ScheduleActivityIndex(db, () => 2)
    for (const kind of ['event', 'startup', 'fallback', 'event'] as const) index.record('work', 'returned', kind)
    assert.deepEqual(index.summary('work', 1, 3)?.triggers, { event: 2, startup: 1, fallback: 1, unclassified: 1 })
  } finally { db.close() }
})
