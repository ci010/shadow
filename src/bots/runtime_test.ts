import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotDeployments } from './deployments.ts'
import { DirectoryBots } from './runtime.ts'

async function project(workspace: string, projectId: string) {
  const deployments = new BotDeployments({ directory: join(workspace, projectId), projectId, runGit: async () => { throw new Error('no git') } })
  for (const id of ['alpha', 'bravo', 'charlie', 'prompt']) {
    const files: Record<string, string> = {
      'BOT.md': `---\nid: ${id}\n${id === 'prompt' ? '' : 'entry: main.ts\n'}---\nDemo.\n`,
    }
    if (id !== 'prompt') files['main.ts'] = `export const instruction: string = '${id}';`
    await deployments.deploy({ id, source: { folderId: 'f', directory: id }, ...deployments.freeze(files), signal: new AbortController().signal })
  }
  return new DirectoryBots(deployments)
}

test('entry warmup limits three concurrent Projects to three inspections total and keeps identical revisions separate', async () => {
  await withTempWorkspace(async workspace => {
    const bots = await Promise.all(['a', 'b', 'c'].map(id => project(workspace, id)))
    let active = 0, peak = 0, calls = 0
    for (const runtime of bots) {
      const discover = runtime.discoverEntry.bind(runtime)
      runtime.discoverEntry = async (...args) => {
        calls++
        peak = Math.max(peak, ++active)
        try { return await discover(...args) } finally { active-- }
      }
    }
    await Promise.all(bots.map(runtime => runtime.discoverAllEntries()))
    assert.deepEqual({ active, peak, calls }, { active: 0, peak: 3, calls: 9 })
    for (const { id, revision } of bots[0].deployments.list()) {
      if (id === 'prompt') continue
      const entries = bots.map(runtime => runtime.discoveredEntry(revision))
      assert.deepEqual(entries.map(entry => entry?.instruction), [id, id, id])
      assert.equal(new Set(entries).size, 3)
    }
  })
})

test('warmup removes cancelled waiters, drains active inspections and releases all permits', async () => {
  await withTempWorkspace(async workspace => {
    const running = await project(workspace, 'running')
    const waiting = await project(workspace, 'waiting')
    const controller = new AbortController()
    const queued = new AbortController()
    const cleanup = Promise.withResolvers<void>()
    let active = 0, started = 0
    running.discoverEntry = async (_id, signal) => {
      active++
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
      await cleanup.promise
      active--
      throw new Error('cancelled')
    }
    waiting.discoverEntry = async () => { started++; return undefined }
    const first = running.discoverAllEntries(controller.signal)
    const second = waiting.discoverAllEntries(queued.signal)
    await Promise.resolve()
    assert.equal(active, 3)
    queued.abort()
    await second
    assert.equal(getEventListeners(queued.signal, 'abort').length, 0)
    controller.abort()
    const retry = waiting.discoverAllEntries()
    await Promise.resolve()
    assert.equal(started, 0)
    cleanup.resolve()
    await first
    assert.equal(active, 0)
    await retry
    assert.equal(started, 3)
  })
})

test('warmup isolates entry failures but propagates enumeration errors', async t => {
  await withTempWorkspace(async workspace => {
    const runtime = await project(workspace, 'p')
    const warn = t.mock.method(console, 'warn', () => {})
    const seen: string[] = []
    runtime.discoverEntry = async id => {
      seen.push(id)
      if (id === 'alpha') throw new Error('bad entry')
      return undefined
    }
    await runtime.discoverAllEntries()
    assert.deepEqual(seen.sort(), ['alpha', 'bravo', 'charlie'])
    assert.equal(warn.mock.callCount(), 1)
    runtime.deployments.snapshots = () => { throw new Error('storage unavailable') }
    await assert.rejects(runtime.discoverAllEntries(), /storage unavailable/)
    assert.equal(seen.length, 3)
  })
})
