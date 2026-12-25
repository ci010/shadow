import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { Cron } from 'croner'
import { withTempWorkspace } from '../testing/workspace.ts'
import { workspacePath } from '../utils/paths.ts'
import { TestCronService as CronService } from './testing.ts'
import { createProjectScope, getProjectScope } from '../projects/scope.ts'

const mondayJob = {
  id: 'monday',
  schedule: '0 9 * * 1',
  task: 'Weekly task',
  createdAt: '2026-09-10T00:00:00.000Z',
  target: { sessionId: 'web:test' },
}

async function writeStore(workspace: string, content: string): Promise<string> {
  await mkdir(workspacePath(workspace, '.cron'), { recursive: true })
  const path = workspacePath(workspace, '.cron', 'jobs.json')
  await writeFile(path, content)
  return path
}

test('schedule startup reads detached definitions without inspecting unrelated Workflow sources', async () => {
  await withTempWorkspace(async workspace => {
    await writeStore(workspace, JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [mondayJob] }))
    const cron = new CronService(workspace)
    try {
      cron.workflow.bindSourceStatus(() => assert.fail('unrelated provider probe'))
      await cron.start()
      const definition = cron.workflow.inspectDefinition('schedule:monday')!
      assert.equal(definition.nodes.length, 1)
      definition.nodes.pop()
      assert.equal(cron.workflow.inspectDefinition('schedule:monday')?.nodes.length, 1)
      assert.throws(() => cron.addJob(mondayJob, 'monday'), /Duplicate/)
      const id = cron.addJob(mondayJob, 'next')
      assert.equal(cron.workflow.hasWorkflowIdentity(`schedule:${id}`), true)
    } finally { await cron.stop() }
  })
})

test('legacy cron jobs are rejected without scheduling or rewriting them', async (t) => {
  await withTempWorkspace(async (workspace) => {
    const raw = JSON.stringify([mondayJob])
    const path = await writeStore(workspace, raw)
    const nextRun = t.mock.method(Cron.prototype, 'nextRun')
    const service = new CronService(workspace)
    try {
      await assert.rejects(service.start(), /Legacy cron schedules.*recreate/)
      assert.equal(nextRun.mock.callCount(), 0)
      assert.deepEqual(service.listJobs(), [])
      assert.equal(await readFile(path, 'utf8'), raw)
    } finally {
      await service.stop()
    }
  })
})

test('versioned jobs use standard weekdays in the configured timezone', async (t) => {
  await withTempWorkspace(async (workspace) => {
    await writeStore(workspace, JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [mondayJob] }))
    const nextRun = t.mock.method(Cron.prototype, 'nextRun')
    const service = new CronService(workspace, 'Asia/Shanghai')
    try {
      await service.start()
      assert.deepEqual(service.listJobs(), [mondayJob])
      const scheduled = nextRun.mock.calls[0]?.this
      assert.ok(scheduled instanceof Cron)
      assert.equal(
        scheduled.nextRun(new Date('2026-09-10T00:00:00Z'))?.toISOString(),
        '2026-09-14T01:00:00.000Z',
      )
    } finally {
      await service.stop()
    }
  })
})

test('invalid cron stores fail without discarding the original data', async (t) => {
  const stores = [
    '',
    '{broken',
    JSON.stringify({ version: 2, jobs: [mondayJob] }),
    JSON.stringify({ version: 1, jobs: [mondayJob] }),
    JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [{ ...mondayJob, schedule: 1 }] }),
    JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [{ ...mondayJob, session: 'origin' }] }),
    JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [{ ...mondayJob, session: 'isolated' }] }),
    JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [{ ...mondayJob, isolated: false }] }),
    JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [mondayJob, mondayJob] }),
  ]
  for (const raw of stores) {
    await t.test(raw || 'empty file', async () => {
      await withTempWorkspace(async (workspace) => {
        const path = await writeStore(workspace, raw)
        const service = new CronService(workspace)
        try {
          await assert.rejects(service.start())
          assert.deepEqual(service.listJobs(), [])
          assert.equal(await readFile(path, 'utf8'), raw)
        } finally {
          await service.stop()
        }
      })
    })
  }
})

test('new cron jobs persist the format version and can be reloaded', async (t) => {
  await withTempWorkspace(async (workspace) => {
    const service = new CronService(workspace)
    const reloaded = new CronService(workspace)
    try {
      await service.start()
      const id = service.addJob({ schedule: '0 9 * * SUN', task: 'Sunday task', target: { sessionId: 'web:test' } })
      // Await the persistence boundary rather than racing a Windows open handle against rename.
      await service.flush()
      const raw = await readFile(workspacePath(workspace, '.cron', 'jobs.json'), 'utf8')
      assert.deepEqual(JSON.parse(raw), { version: 1, ownershipVersion: 2, jobs: service.listJobs() })

      await service.stop()
      await reloaded.start()
      assert.equal(reloaded.listJobs()[0]?.id, id)
      assert.equal(reloaded.listJobs()[0]?.schedule, '0 9 * * SUN')
      assert.ok(Date.parse(reloaded.nextJobRun(id)!) > Date.now())
      assert.equal(reloaded.removeJob(id), true)
      assert.equal(reloaded.nextJobRun(id), null)
      await t.waitFor(async () => {
        const raw = await readFile(workspacePath(workspace, '.cron', 'jobs.json'), 'utf8')
        assert.deepEqual(JSON.parse(raw), { version: 1, ownershipVersion: 2, jobs: [] })
        return true
      })
    } finally {
      await service.stop()
      await reloaded.stop()
    }
  })
})

test('same-name cron jobs bind runtime scope and stopping one drains only its own execution and writes', async (t) => {
  await withTempWorkspace(async (root) => {
    const homes = [join(root, 'a'), join(root, 'b')]
    const scopes = [createProjectScope('a'), createProjectScope('b')]
    const services = homes.map((home, i) => new CronService(home, 'UTC', scopes[i]))
    const scheduled: Cron[] = []
    const nextRun = t.mock.method(Cron.prototype, 'nextRun')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const calls = [0, 0]
    let signal: AbortSignal | undefined
    try {
      for (let i = 0; i < services.length; i++) {
        await writeStore(homes[i], JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [mondayJob] }))
        services[i].setHandler(async (_job, abort) => {
          assert.equal(getProjectScope(), scopes[i])
          calls[i]++
          if (i === 0) {
            signal = abort
            entered.resolve()
            await release.promise
          }
        })
        const before = nextRun.mock.callCount()
        await services[i].start()
        const cron = nextRun.mock.calls[before]?.this
        assert(cron instanceof Cron)
        scheduled.push(cron)
      }
      const running = scheduled[0].trigger()
      await entered.promise
      let stopped = false
      const stopping = services[0].stop().then(() => { stopped = true })
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(signal?.aborted, true)
      assert.equal(stopped, false)
      await scheduled[1].trigger()
      assert.deepEqual(calls, [1, 1])
      release.resolve()
      await Promise.all([running, stopping])
      await scheduled[0].trigger()
      await scheduled[1].trigger()
      assert.deepEqual(calls, [1, 2])
      services[1].addJob({ schedule: '0 10 * * MON', task: 'B only', target: { sessionId: 'web:test' } })
      await services[1].stop()
      const a = JSON.parse(await readFile(workspacePath(homes[0], '.cron', 'jobs.json'), 'utf8'))
      const b = JSON.parse(await readFile(workspacePath(homes[1], '.cron', 'jobs.json'), 'utf8'))
      assert.equal(a.jobs.length, 1)
      assert.equal(b.jobs.length, 2)
      assert.equal(b.jobs[1].task, 'B only')
      assert.throws(() => services[0].addJob({ schedule: 'every 1m' }), /stopped/)
    } finally {
      release.resolve()
      await Promise.all(services.map((service) => service.stop()))
      scopes.forEach((scope) => scope.close())
    }
  })
})

test('automation mutations and admitted run lifecycle notify, reads and no-op controls do not', async () => {
  await withTempWorkspace(async workspace => {
    const service = new CronService(workspace)
    let changes = 0
    let inventoryInvalidations = 0
    service.setOnChanged(reason => { changes++; if (reason === 'inventory') inventoryInvalidations++ })
    let finish!: () => void
    service.setHandler(async () => new Promise<void>(resolve => { finish = resolve }))
    try {
      const id = service.addJob({ schedule: '0 0 1 1 *', session: 'fresh', task: 'fixture' })
      assert.equal(changes, 1)
      service.listJobs(); service.listJobs()
      await service.setJobEnabled(id, true)
      assert.equal(changes, 1)
      await service.setJobEnabled(id, false)
      assert.equal(changes, 2)
      const run = service.runNow(id)
      await Promise.resolve()
      assert.equal(changes, 3, 'Run admission notifies before completion')
      const duplicate = service.runNow(id)
      assert.equal(changes, 3, 'Overlapping admission does not notify twice')
      for (let i = 0; i < 100 && !finish; i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(typeof finish, 'function')
      finish()
      await Promise.all([run, duplicate])
      assert.equal(changes, 4)
      assert.equal(inventoryInvalidations, 2, 'Run lifecycle must not invalidate broad session inventory')
      assert.equal(service.removeJob(id), true)
      assert.equal(changes, 5)
      assert.equal(service.removeJob(id), false)
      assert.equal(changes, 5)
    } finally { await service.stop() }
  })
})
