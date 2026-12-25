import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createProjectScope, getProjectScope } from '../../projects/scope.ts'
import { StartupMaintenanceQueue } from './startup-maintenance.ts'

test('maintenance waits for host readiness, isolates Project generations and limits each lane', async t => {
  const scopes = ['a', 'b', 'c', 'd', 'e', 'f'].map(createProjectScope)
  const queue = new StartupMaintenanceQueue(scope => scope !== scopes[4])
  const stats = Promise.withResolvers<void>(), knowledge = Promise.withResolvers<void>()
  const entered: string[] = []
  const errors = t.mock.method(console, 'error', () => {})
  try {
    for (const scope of scopes) queue.enqueue(scope, {
      stats: async () => {
        assert.equal(getProjectScope(), scope)
        entered.push(`stats:${scope.projectId}`)
        await stats.promise
        if (scope === scopes[0]) throw new Error('synthetic index failure')
      },
      knowledge: async () => {
        assert.equal(getProjectScope(), scope)
        entered.push(`knowledge:${scope.projectId}`)
        await knowledge.promise
      },
    })
    await turn()
    assert.equal(entered.length, 0)
    queue.open()
    assert.equal(entered.length, 0, 'no synchronous scan in ready notification')
    await turn()
    assert.deepEqual(entered, ['stats:a', 'stats:b', 'knowledge:a'])
    queue.remove(scopes[2]!)
    scopes[3]!.close()
    stats.resolve()
    await turn(); await turn()
    assert.deepEqual(entered.slice(3), ['stats:f'])
    assert.equal(errors.mock.callCount(), 1)
    knowledge.resolve()
    await turn(); await turn(); await turn()
    assert.deepEqual(entered.slice(4), ['knowledge:b', 'knowledge:f'])
    const replacement = createProjectScope('c')
    queue.enqueue(replacement, {
      stats: async () => { entered.push('replacement') }, knowledge: async () => {},
    })
    await turn()
    assert.equal(entered.at(-1), 'replacement')
    replacement.close()
  } finally {
    queue.close(); stats.resolve(); knowledge.resolve()
    for (const scope of scopes) scope.close()
  }
})

test('shutdown cancels queued work even after a dispatch turn is scheduled', async () => {
  const queue = new StartupMaintenanceQueue(() => true)
  const scope = createProjectScope('fixture')
  let starts = 0
  const work = async () => { starts++ }
  queue.open()
  queue.enqueue(scope, { stats: work, knowledge: work })
  queue.close()
  queue.enqueue(scope, { stats: work, knowledge: work })
  await turn()
  assert.equal(starts, 0)
  scope.close()
})
