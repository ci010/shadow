import { projectStoragePath } from '../utils/data-paths.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import type { SessionStore } from '../sessions/session-store.ts'
import { assertSessionProjectOwnership, reserveRemoteSessionWorkdirs } from './session-ownership.ts'
import { ProjectCatalog } from './catalog.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name} validates project ownership without changing IDs, lineage or history`, async () => {
    await withTempWorkspace(async root => {
      let store: SessionStore = new Store(join(root, 'sessions'))
      try {
      await store.init()
      const state = { sessionId: 'web:owned', projectId: 'default', segmentIndex: 2, parent: { id: 'web:parent', physicalId: 'web:parent-1', index: 3 }, folderId: 'folder' }
      const events = [{ previous_physical_id: 'older', timestamp: '2026-01-01T00:00:00Z' }, { role: 'assistant', tool_calls: [{ id: 'call1' }] }, { role: 'tool', tool_call_id: 'call1', content: 'kept' }]
      await store.saveState(state.sessionId, state)
      await store.createSessionLog('physical-segment', events)
      await assertSessionProjectOwnership(store, 'default')
      await assertSessionProjectOwnership(store, 'default')
      store.close?.()
      store = new Store(join(root, 'sessions'))
      await store.init()
      assert.deepEqual(JSON.parse(JSON.stringify(await store.getState(state.sessionId))), { ...state, projectId: 'default', ownershipVersion: 2 })
      const actual = []
      for await (const event of store.readSessionLog('physical-segment')) actual.push(event)
      assert.deepEqual(actual, events)
      await assert.rejects(assertSessionProjectOwnership(store, 'other'), /does not belong/)
      await store.saveState('web:unowned', { sessionId: 'web:unowned', segmentIndex: 0 })
      await assert.rejects(assertSessionProjectOwnership(store, 'default'), /does not belong/)
      } finally { store.close?.() }
    })
  })
}

test('remote reservations reject a foreign persistence format before committing claims', async t => {
  await withTempWorkspace(async root => {
    const home = join(root, 'project-home')
    const directory = projectStoragePath(home, '.sessions')
    const catalog = new ProjectCatalog(join(root, 'host.projects'))
    await catalog.init()
    const jsonl = new JsonlSessionStore(directory)
    await jsonl.init()
    await jsonl.saveState('web:owned', {
      sessionId: 'web:owned', segmentIndex: 0, projectId: 'default',
      workdir: { version: 2, nodeId: 'child', workdirId: 'grant' },
    })

    // Restore the prototype spies before the outer fixture also scans both formats.
    await t.test('remote reservations validate and collect each persistence snapshot only once', async t => {
      await withTempWorkspace(async root => {
        const home = join(root, 'home')
        const directory = projectStoragePath(home, '.sessions')
        const catalog = new ProjectCatalog(join(root, 'host.projects'))
        await catalog.init()
        const jsonl = new JsonlSessionStore(directory)
        await jsonl.init()
        await jsonl.saveState('owned-jsonl', {
          sessionId: 'owned-jsonl', segmentIndex: 0, projectId: 'default',
        })
        const sqlite = new SqliteSessionStore(directory)
        try {
          await sqlite.saveState('owned-sqlite', { sessionId: 'owned-sqlite', segmentIndex: 0, projectId: 'default' })
        } finally { sqlite.close() }
        const jsonlReads = t.mock.method(JsonlSessionStore.prototype, 'listAllStates')
        const sqliteReads = t.mock.method(SqliteSessionStore.prototype, 'listAllStates')
        await reserveRemoteSessionWorkdirs(home, catalog, 'default')
        assert.equal(jsonlReads.mock.callCount(), 1)
        assert.equal(sqliteReads.mock.callCount(), 1)
      })
    })
    const sqlite = new SqliteSessionStore(directory)
    try {
      await sqlite.saveState('web:foreign', { sessionId: 'web:foreign', segmentIndex: 0, projectId: 'foreign' })
    } finally { sqlite.close() }
    await assert.rejects(reserveRemoteSessionWorkdirs(home, catalog, 'default'), /does not belong/)
    assert.deepEqual(catalog.remoteClaims(), [])
  })
})

test('cron-only persisted V1 targets reserve ownership without sessions; invalid targets and foreign owners fail closed', async () => {
  await withTempWorkspace(async root => {
    const { mkdir, writeFile, readFile } = await import('node:fs/promises')
    const home = join(root, 'home')
    const cronPath = projectStoragePath(home, '.cron/jobs.json')
    await mkdir(projectStoragePath(home, '.cron'), { recursive: true })
    const old = { version: 1, nodeId: 'child', capabilityId: 'cron-only' }
    const data = { version: 1, ownershipVersion: 2, jobs: [{ id: 'job', session: 'fresh', enabled: false,
      schedule: 'every 1h', createdAt: '2026-01-01T00:00:00.000Z', workdir: old }] }
    const original = JSON.stringify(data)
    await writeFile(cronPath, original)
    const catalog = new ProjectCatalog(join(root, 'host')); await catalog.init()
    await reserveRemoteSessionWorkdirs(home, catalog, 'default')
    assert.deepEqual(catalog.remoteClaims().map(c => c.workdir), [{ version: 2, nodeId: 'child', workdirId: 'cron-only' }])
    assert.equal(await readFile(cronPath, 'utf8'), original, 'ownership scanning never rewrites job configuration')
    for (const workdir of [null, {}, { version: 3, nodeId: 'child', workdirId: 'unknown' }]) {
      await writeFile(cronPath, JSON.stringify({ ...data, jobs: [{ ...data.jobs[0], workdir }] }))
      await assert.rejects(reserveRemoteSessionWorkdirs(home, catalog, 'default'), /workdir/)
    }
    await writeFile(cronPath, JSON.stringify({ ...data, jobs: [{ ...data.jobs[0], projectId: 'foreign' }] }))
    await assert.rejects(reserveRemoteSessionWorkdirs(home, catalog, 'default'), /another project/)
  })
})

for (const scenario of ['cron', 'jsonl', 'sqlite', 'ownership', 'reserve'] as const) {
  test(`reservation failure logs only safe classification at ${scenario} stage`, async t => {
    await withTempWorkspace(async root => {
      const { mkdir, writeFile } = await import('node:fs/promises')
      const home = join(root, 'private-home')
      const directory = projectStoragePath(home, '.sessions')
      const catalog = new ProjectCatalog(join(root, 'host'))
      await catalog.init()
      const secret = 'PRIVATE_SESSION_CONTENT_AND_ID'
      const failure = Object.assign(new SyntaxError(`${root}: ${secret}`), { code: secret })
      const logs: unknown[][] = []
      t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args) })
      if (scenario === 'cron') {
        await mkdir(projectStoragePath(home, '.cron'), { recursive: true })
        await writeFile(projectStoragePath(home, '.cron/jobs.json'), `{"${secret}": INVALID}`)
      } else {
        await mkdir(directory, { recursive: true })
        t.mock.method(JsonlSessionStore.prototype, 'listAllStates', async () => {
          if (scenario === 'jsonl') throw failure
          return scenario === 'ownership'
            ? { [secret]: { sessionId: secret, projectId: secret, segmentIndex: 0 } }
            : {}
        })
        if (scenario === 'sqlite') {
          const sqlite = new SqliteSessionStore(directory)
          sqlite.close()
          t.mock.method(SqliteSessionStore.prototype, 'listAllStates', async () => { throw failure })
        }
        if (scenario === 'reserve') t.mock.method(catalog, 'reserveRemoteWorkdirs', () => { throw failure })
      }
      await assert.rejects(reserveRemoteSessionWorkdirs(home, catalog, 'default'), error => {
        if (scenario !== 'cron' && scenario !== 'ownership') assert.equal(error, failure, 'original failure is preserved')
        return true
      })
      assert.deepEqual(logs, [[`[projects] session_storage_validation_failed stage=${scenario} source=${scenario === 'ownership' ? 'jsonl' : scenario === 'reserve' ? 'catalog' : scenario} error=${scenario === 'ownership' ? 'Error' : 'SyntaxError'}`]])
      assert.ok(!JSON.stringify(logs).includes(secret))
      assert.ok(!JSON.stringify(logs).includes(root))
      assert.deepEqual(catalog.remoteClaims(), [])
    })
  })
}

test('reservation diagnostics allowlist codes, reject arbitrary names and survive broken sinks', async t => {
  await withTempWorkspace(async root => {
    const catalog = new ProjectCatalog(join(root, 'host'))
    await catalog.init()
    const logs: unknown[][] = []
    const sink = t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args) })
    const errors = [
      { code: 'SQLITE_CORRUPT', name: 'private-name', message: 'private-content' },
      { code: 'private-code', name: 'private-name', message: 'private-content' },
      null,
      { get code(): string { throw new Error('private-accessor') } },
    ]
    let failure: unknown
    t.mock.method(catalog, 'reserveRemoteWorkdirs', () => { throw failure })
    for (const [index, error] of errors.entries()) {
      failure = error
      await assert.rejects(reserveRemoteSessionWorkdirs(root, catalog, 'default'), actual => { assert.equal(actual, error); return true })
      assert.deepEqual(logs.at(-1), [`[projects] session_storage_validation_failed stage=reserve source=catalog error=${index === 0 ? 'SQLITE_CORRUPT' : 'unknown'}`])
    }
    sink.mock.mockImplementation(() => { throw new Error('sink failure') })
    await assert.rejects(reserveRemoteSessionWorkdirs(root, catalog, 'default'), actual => { assert.equal(actual, failure); return true })
  })
})
