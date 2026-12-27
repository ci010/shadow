import assert, { deepEqual as assertEquals } from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readFile, rm } from 'node:fs/promises'
import { appDataPaths } from '../utils/data-paths.ts'
import { validateRegistrySnapshot } from '../cluster/contracts.ts'
import { AutomationReplyLedger } from '../sessions/automation-reply-ledger.ts'
import { SessionImportService } from '../session-imports/service.ts'
import { createTempWorkspace } from '../testing/workspace.ts'
import { ConfigSchema } from '../config/schema.ts'
import { startMainRuntime } from './main/start.ts'
import { EventService } from '../events/service.ts'
import { SessionManager } from '../sessions/session-manager.ts'

test('Main runtime supports a relative workspace, readiness, idempotent shutdown, and completion', async () => {
  const workspace = await createTempWorkspace()
  const originalCwd = process.cwd()
  try {
    process.chdir(workspace)
    const config = ConfigSchema.parse({
      agent: { workspace: '.' },
      channels: {},
      mcp: {},
    })

    const runtime = await startMainRuntime(config, {
      gateway: { host: '127.0.0.1', port: 0 },
    })

    await runtime.ready
    assertEquals(await Promise.all([runtime.shutdown(), runtime.shutdown()]), [
      undefined,
      undefined,
    ])
    await runtime.finished
    // The stable filename predates the v2 snapshot format.
    const snapshot = JSON.parse(await readFile(join(appDataPaths(workspace).devices, 'registry.v1.json'), 'utf8'))
    assert.equal(snapshot.version, 2)
    assert(validateRegistrySnapshot(snapshot).success)
  } finally {
    process.chdir(originalCwd)
    await rm(workspace, { recursive: true })
    await rm(`${workspace}.projects`, { recursive: true, force: true })
  }
})

test('Main releases Project reply and import databases before restarting in the same home', { timeout: 20_000 }, async t => {
  const workspace = await createTempWorkspace()
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const databases = new Map<string, DatabaseSync>()
  const exec = DatabaseSync.prototype.exec
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    const file = this.location()
    if (file && ['automation-replies.sqlite', 'session-imports.sqlite'].includes(basename(file))) {
      databases.set(basename(file), this)
    }
    return exec.call(this, sql)
  })
  const config = ConfigSchema.parse({ agent: { workspace }, channels: {}, network: { proxyEnabled: false }, mcp: {} })
  for (let round = 0; round < 2; round++) {
    databases.clear()
    const reservation = createServer().listen(0, '127.0.0.1')
    await once(reservation, 'listening')
    const address = reservation.address()
    assert(address && typeof address !== 'string')
    await new Promise<void>(resolve => reservation.close(() => resolve()))
    const gateway = { host: '127.0.0.1', port: address.port, launchCredential: 'synthetic-project-restart' }
    const runtime = await startMainRuntime(config, { gateway })
    try {
      await runtime.ready
      // Import storage is lazy. Exercise an actual scoped read before shutdown.
      const res = await fetch(`http://${gateway.host}:${gateway.port}/projects/default/api/session-imports`, {
        headers: { Authorization: `Bearer ${gateway.launchCredential}`, 'X-Shadow-Import-Project': 'default' },
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), { archives: [] })
      assert.equal(databases.size, 2)
      for (const db of databases.values()) assert.equal(db.isOpen, true)
    } finally { await Promise.all([runtime.shutdown(), runtime.shutdown()]) }
    // macOS permits unlinking open databases, unlike Windows. Check the actual handles.
    for (const [file, db] of databases) assert.equal(db.isOpen, false, `${file} remained open`)
  }
})

test('Main finishes remaining cleanup and surfaces producer shutdown failures', { timeout: 10_000 }, async (t) => {
  const workspace = await createTempWorkspace()
  const originalCwd = process.cwd()
  const stopSessions = SessionManager.prototype.stop
  t.mock.method(SessionManager.prototype, 'stop', async function (this: SessionManager) {
    await stopSessions.call(this)
    throw new Error('Fixture session cleanup failure')
  })
  const stopEvents = t.mock.method(EventService.prototype, 'stop')
  const closeReplies = t.mock.method(AutomationReplyLedger.prototype, 'close')
  const closeImports = t.mock.method(SessionImportService.prototype, 'close')
  try {
    process.chdir(workspace)
    const config = ConfigSchema.parse({ agent: { workspace: '.' }, channels: {}, mcp: {} })
    const runtime = await startMainRuntime(config, { gateway: { host: '127.0.0.1', port: 0 } })
    await runtime.ready
    await assert.rejects(runtime.shutdown(), (error: unknown) => {
      assert(error instanceof AggregateError)
      assert(error.errors.some((cause) => cause instanceof Error && cause.message === 'Fixture session cleanup failure'))
      return true
    })
    await runtime.finished
    assert.equal(stopEvents.mock.callCount(), 1)
    assert.equal(closeReplies.mock.callCount(), 1)
    assert.equal(closeImports.mock.callCount(), 1)
  } finally {
    process.chdir(originalCwd)
    await rm(workspace, { recursive: true, force: true })
    await rm(`${workspace}.projects`, { recursive: true, force: true })
  }
})
