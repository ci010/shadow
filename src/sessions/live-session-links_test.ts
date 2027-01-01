import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { Bus } from '../bus/bus.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState } from './session-store.ts'
import { LiveSessionLinks } from './session-catalog.ts'

test('link replacement preserves first match and does not grant access to stale candidates', () => {
  const rows: Record<string, SessionState> = {}
  const links = new LiveSessionLinks(() => rows)
  links.reset()
  const row = (sessionId: string, key: string, owner: string): SessionState => ({
    sessionId, segmentIndex: 0, mode: 'task', parentSessionId: owner, executionKey: key,
  })
  links.set(row('virtual:a', 'old', 'web:x'))
  links.set(row('virtual:b', 'key', 'web:y'))
  links.set(row('virtual:a', 'key', 'web:y'))
  assert.equal(links.execution('old'), undefined)
  assert.equal(links.execution('key')?.sessionId, 'virtual:a')
  assert.deepEqual(links.children('web:x'), [])
  assert.deepEqual(links.children('web:y').map(s => s.sessionId), ['virtual:a', 'virtual:b'])
  // Deliberately invalidate the first cached candidate outside the normal write path.
  rows['virtual:a'] = row('virtual:a', 'other', 'web:z')
  assert.equal(links.execution('key')?.sessionId, 'virtual:b')
  assert.deepEqual(links.children('web:y'), [rows['virtual:b']])
  links.reset()
  assert.equal(links.execution('other'), rows['virtual:a'])
  links.remove('virtual:a')
  assert.equal(links.execution('other'), undefined)
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: live admissions and descendants avoid registry enumeration across reload and eviction`, async t => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const manager = new SessionManager({ workspace, store, projectId: 'p', bus: new Bus(),
        backgroundTasks: { listTasks: () => [], detachSessionOutput: async () => {} },
        agentTypes: { resolve: () => ({ name: 'general' }) },
        getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 999, temperature: 0 }),
      } as unknown as SessionManagerDeps)
      const runtime = manager as unknown as {
        saveState(id: string, state: SessionState): Promise<void>
        hasFollowUpAsyncWork(id: string): boolean
        detailDelegates(state: SessionState): Promise<SessionState[]>
      }
      const row = (sessionId: string): SessionState => ({ sessionId, projectId: 'p', mode: 'session',
        ownershipVersion: 2, parentSessionId: null, physicalIdVersion: 2, automationVersion: 1, segmentIndex: 0, executionStatus: 'completed' })
      const root = row('web:root')
      const task = (id: string): SessionState => ({ ...row(id), mode: 'task', parentSessionId: root.sessionId,
        executionId: id, executionKey: 'same' })
      const load = store.listAllStates.bind(store)
      let scans = 0, unrelated = 0
      store.listAllStates = async () => {
        const rows = await load()
        for (let i = 0; i < 512; i++) rows[`web:other-${i}`] = row(`web:other-${i}`)
        return new Proxy(rows, {
          ownKeys(target) { scans++; return Reflect.ownKeys(target) },
          get(target, key) {
            if (String(key).startsWith('web:other-')) unrelated++
            return Reflect.get(target, key)
          },
        })
      }
      const receipt = async (key: string) => JSON.parse(await manager.executeOnce(key, async () => 'null'))?.sessionId
      const children = async () => (await runtime.detailDelegates(root)).map(s => s.sessionId)
      try {
        await store.saveState(root.sessionId, root)
        await store.saveState('web:legacy', { ...row('web:legacy'), mode: undefined, parentSessionId: root.sessionId })
        await manager.start()
        assert.equal(manager.getSessionState('web:legacy')?.mode, 'session')
        scans = unrelated = 0
        await manager.buildSession('virtual:first', undefined, { mode: 'task', parentSessionId: root.sessionId, executionKey: 'same' })
        await runtime.saveState('virtual:second', task('virtual:second'))
        assert.equal(await receipt('same'), 'virtual:first')
        assert.equal(await receipt('absent'), undefined)
        assert.deepEqual(await children(), ['virtual:first', 'virtual:second'])
        assert.equal(runtime.hasFollowUpAsyncWork(root.sessionId), true)
        await runtime.saveState('virtual:first', task('virtual:first'))
        assert.equal(runtime.hasFollowUpAsyncWork(root.sessionId), false)
        const failure = t.mock.method(store, 'saveState', async () => { throw Error('write failed') })
        await assert.rejects(runtime.saveState('virtual:first', { ...task('virtual:first'), executionKey: 'lost' }), /write failed/)
        failure.mock.restore()
        assert.equal(await receipt('lost'), undefined)
        assert.equal(await receipt('same'), 'virtual:first')
        assert.equal((await manager.getSessionDetails(root.sessionId))?.sessionId, root.sessionId)
        assert.equal(await manager.getSessionDetails(root.sessionId, 'wrong-0'), null)
        assert.deepEqual({ scans, unrelated }, { scans: 0, unrelated: 0 })
        await manager.deleteSession('virtual:first')
        assert.equal(await receipt('same'), 'virtual:second')
        assert.deepEqual(await children(), ['virtual:second'])
        const fresh: SessionState = { ...task('cron:run'), executionKey: 'fresh',
          automation: { jobId: 'job', name: 'Job', runId: 'run', contextMode: 'fresh', startedAt: '2026-01-01T00:00:00Z' },
          statePersistence: { version: 1, kind: 'fresh-automation', jobId: 'job' } }
        await manager.stop()
        await store.saveState(fresh.sessionId, fresh)
        await manager.start()
        scans = unrelated = 0
        assert.equal(await receipt('fresh'), fresh.sessionId)
        const pending = { ...task('virtual:pending'), executionKey: 'callback', parentSessionId: fresh.sessionId, reportTo: fresh.sessionId }
        await runtime.saveState(pending.sessionId, pending)
        assert.equal(await manager.finalizeAutomation(fresh.sessionId), false)
        await runtime.saveState(pending.sessionId, { ...pending, completionReported: true })
        assert.equal(await manager.finalizeAutomation(fresh.sessionId), true)
        assert.equal(manager.getSessionState(fresh.sessionId), null)
        assert.equal(await receipt('fresh'), fresh.sessionId)
        assert.deepEqual({ scans, unrelated }, { scans: 0, unrelated: 0 })
        await manager.stop()
        await store.deleteState('virtual:second')
        await store.saveState('virtual:third', task('virtual:third'))
        await manager.start()
        scans = unrelated = 0
        assert.equal(await receipt('same'), 'virtual:third')
        assert.equal(await receipt('fresh'), fresh.sessionId)
        assert.deepEqual(await children(), ['virtual:third', fresh.sessionId, pending.sessionId])
        assert.equal((await manager.querySessionHistoryStates({ parentId: root.sessionId })).total, 2)
        assert.deepEqual({ scans, unrelated }, { scans: 0, unrelated: 0 })
      } finally { await manager.stop(); store.close() }
    })
  })
}
