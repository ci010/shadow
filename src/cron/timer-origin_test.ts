import assert from 'node:assert/strict'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import { EventService } from '../events/service.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { TestCronService } from './testing.ts'
import { CronDispatcher } from './dispatch.ts'
import { userScheduleHandler } from './user-execution.ts'

test('only the scheduled direct delivery is eligible for cron-only Work suppression', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-01-01T00:00:00Z') })
  await withTempWorkspace(async dir => {
    const cron = new TestCronService(dir)
    const delivered: [string, boolean][] = []
    const events = new EventService(dir, new Bus(), async (id, input) => {
      assert.equal(input.source.kind, 'event')
      delivered.push([id, !!input.source.scheduledTick])
      return { status: 'accepted', sessionId: id, inputId: input.id }
    })
    const sessions = { assertCanScheduleSession: (from: string, to: string) => {
      assert.equal(from, 'web:origin'); assert.equal(to, 'web:target')
    } } as unknown as SessionManager
    const dispatcher = new CronDispatcher(sessions, async (_job, targetSessionId, _signal, scheduledTick) => {
      await events.emit({ type: 'cron-tick', source: 'cron', targetSessionId, meta: { scheduledTick: true } }, scheduledTick)
    })
    try {
      await events.start()
      events.subscribe({ sessionId: 'web:subscriber', event: 'cron-tick' })
      cron.setHandler(userScheduleHandler(sessions, dispatcher))
      await cron.start()
      const id = cron.addJob({ session: 'existing', task: 'fixture', schedule: 'every 60s', target: { sessionId: 'web:target' }, originSessionId: 'web:origin' })
      const settle = async () => {
        while (cron.isRunning(id)) await new Promise(resolve => setImmediate(resolve))
      }
      for (const trial of [true, false]) {
        await cron.triggerUserJob(id, new AbortController().signal, trial)
        await settle()
      }
      await cron.runNow(id)
      t.mock.timers.tick(60_000)
      await settle()
      assert.deepEqual(delivered.filter(([id]) => id === 'web:target').map(([, tick]) => tick), [false, false, false, true])
      assert.equal(delivered.length, 4, 'directed ticks are not broadcast to subscribers')
      await events.emit({ type: 'cron-tick', source: 'cron', meta: { scheduledTick: true } })
      assert.deepEqual(delivered.at(-1), ['web:subscriber', false])
    } finally { await cron.stop(); await events.stop() }
  })
})
