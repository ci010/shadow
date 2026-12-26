import assert from 'node:assert/strict'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { LEARNING_AUTOMATIONS } from './contracts.ts'
import { TestCronService } from './testing.ts'

const builtin = LEARNING_AUTOMATIONS.encapsulator
const old = { ...builtin, source: 'learning' as const, session: 'fresh' as const, schedule: 'every 1800000ms' }

for (const [label, previous, current, accepted] of [
  ['interval only', old, old, true],
  ['pre-Dreaming name', { ...old, name: 'Encapsulation' }, old, true],
  ['task changed', old, { ...old, task: 'different' }, false],
  ['non-learning source', old, { ...old, source: 'cron' as const }, false],
  ['unknown managed identity', { ...old, id: 'learning:fixture' }, { ...old, id: 'learning:fixture' }, false],
  ['non-interval snapshot', { ...old, schedule: '0 1 * * *' }, old, false],
] as const) {
  test(`pending managed learning workflow after restart: ${label}`, async () => withTempWorkspace(async directory => {
    const workflow = `schedule:${previous.id}`
    const prior = new TestCronService(directory)
    try {
      await prior.start()
      const { id, ...def } = previous
      prior.registerManagedJob(id, def, 1800000, async () => assert.fail('old handler'))
      prior.workflow.admit([{ workflow, source: { kind: 'schedule', id: previous.id },
        observations: [{ id: 'fixture', data: { scheduledAt: new Date().toISOString() } }] }])
      assert.equal(prior.workflow.pending(workflow).length, 1)
    } finally { await prior.stop() }
    const next = new TestCronService(directory)
    try {
      await next.start()
      const calls: string[] = []
      next.registerManagedJob(current.id, { ...current, schedule: 'every 3600000ms' }, 3600000, async job => { calls.push(job.schedule) })
      await next.workflow.drain(workflow)
      assert.deepEqual(calls, accepted ? [previous.schedule] : [])
      assert.equal(next.workflow.pending(workflow).length, accepted ? 0 : 1)
      if (!accepted) assert.equal(next.workflow.inspect().runs[0].error, 'authority_unavailable')
      await next.workflow.drain(workflow)
      assert.equal(calls.length, Number(accepted))
    } finally { await next.stop() }
  }))
}
