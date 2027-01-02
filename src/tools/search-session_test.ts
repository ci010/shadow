import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SessionManager, type SessionManagerDeps } from '../sessions/session-manager.ts'
import { PhysicalHistoryOwnershipError } from '../sessions/session-history.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import type { SessionState } from '../sessions/session-store.ts'
import type { TopicService } from '../sessions/topics.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { createSessionsHandler } from '../vfs/mounts.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import type { ExecutionContext } from './context.ts'
import { GrepTool } from './ripgrep.ts'

const state = (): SessionState => ({ projectId: 'p', sessionId: 'web:demo', segmentIndex: 0, physicalIdVersion: 2 })
const context = { sessionId: 'web:actor', projectId: 'p', signal: new AbortController().signal } as ExecutionContext
const args = { path: 'v:sessions', pattern: '^item .+$' }
function grepTool(reader: Parameters<typeof createSessionsHandler>[0]) {
  const handlers = createSessionsHandler(reader, () => ({
    assertActor(project: string) { if (project !== 'p') throw new Error('denied') },
    summaries: async () => [],
  } as unknown as TopicService))
  const vfs = new VirtualFs()
  vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
  return new GrepTool('.', vfs)
}

test('session grep probes exact SQLite versions, not timestamps, counts or cached headers', () =>
  withTempWorkspace(async workspace => {
    const store = new SqliteSessionStore(workspace)
    try {
      await store.init()
      const row = state(), id = row.sessionId, physical = physicalSessionId(row)
      const manager = new SessionManager({ workspace, store, projectId: 'p' } as unknown as SessionManagerDeps)
      const sessions: Record<string, unknown> = {}
      Object.assign(manager, { sessionStates: { [id]: row }, sessions })
      let reads = 0
      const original = manager.getHistory.bind(manager)
      manager.getHistory = (...params) => { reads++; return original(...params) }
      const grep = grepTool(manager)
      await store.createSessionLog(physical, [{ role: 'user', content: 'item old' }])
      assert.match(await grep.execute(args, context), /item old/)
      row.focus = 'fresh header'
      assert.match(await grep.execute({ ...args, pattern: 'fresh header' }, context), /fresh header/)
      assert.equal(reads, 1)
      await assert.rejects(grep.execute(args, { ...context, projectId: 'foreign' }), /denied/)
      assert.match(await grep.execute(args, { ...context, sessionId: 'web:other' }), /item old/)
      assert.equal(reads, 2)
      const db = new DatabaseSync(join(workspace, 'sessions.db'))
      try { db.prepare('UPDATE session_logs SET data = ?').run(JSON.stringify({ role: 'user', content: 'item new' })) }
      finally { db.close() }
      assert.match(await grep.execute(args, context), /item new/)
      await store.appendRawEvents(physical, [{ role: 'user', content: 'item extra' }])
      assert.match(await grep.execute({ ...args, offset: 1 }, context), /item extra/)
      assert.equal(reads, 4)
      sessions[id] = { history: [{ role: 'user', content: 'item active' }] }
      assert.match(await grep.execute(args, context), /item active/)
      delete sessions[id]
      await store.createSessionLog('ancestor', [{ role: 'user', content: 'item inherited' }])
      row.parent = { id: 'web:parent', physicalId: 'ancestor', index: 1 }
      assert.match(await grep.execute(args, context), /item inherited/)
      delete row.parent
      await store.deleteSessionLog(physical)
      assert.equal(await grep.execute(args, context), 'No matches found')
      await store.createSessionLog(physical, [{ role: 'user', content: 'item reset' }])
      assert.match(await grep.execute(args, context), /item reset/)
      assert.equal(reads, 8)
    } finally { store.close() }
  }))

test('session grep rejects an unstable read, skips oversize entries and honors abort even on a hit', async () => {
  const row = state()
  const controller = new AbortController()
  let stamp = 'old', reads = 0, abort = false
  const grep = grepTool({
    listSessions: () => [row], getSessionState: () => row,
    searchHistoryVersion: async () => { if (abort) controller.abort(); return stamp },
    getHistory: async () => {
      reads++
      const content = 'item ' + (stamp === 'oversize' ? 'x'.repeat(550_000) : stamp)
      if (stamp === 'old') stamp = 'new'
      return { total: 1, messages: [{ role: 'user', content }] }
    },
  })
  for (let i = 0; i < 3; i++) assert.match(await grep.execute(args, context), /item new/)
  assert.equal(reads, 3) // crossed read + logical retry, stable read, hit
  abort = true
  await assert.rejects(grep.execute(args, { ...context, signal: controller.signal }), { name: 'AbortError' })
  assert.equal(reads, 3)
  abort = false
  stamp = 'oversize'
  for (let i = 0; i < 2; i++) assert.match(await grep.execute(args, context), /item xxx/)
  assert.equal(reads, 5)
})

test('version admission rejects cold states, aliases and a state replacement during the probe', async () => {
  const row = state(), id = row.sessionId, physical = physicalSessionId(row)
  const aliases: Record<string, string> = {}
  const sessionStates: Record<string, SessionState> = {}
  let probes = 0
  const store = {
    searchableLogVersions: true,
    async displayLogVersion() {
      probes++
      sessionStates[id] = { ...row }
      return { stamp: 'v1', lineage: 'a' }
    },
  }
  const manager = new SessionManager({ projectId: 'p', store, sessionIdentityAliases: aliases } as unknown as SessionManagerDeps)
  Object.assign(manager, { sessionStates })
  assert.equal(await manager.searchHistoryVersion(row, physical), undefined)
  sessionStates[id] = row
  aliases[id] = 'web:another'
  assert.equal(await manager.searchHistoryVersion(row, physical), undefined)
  delete aliases[id]
  aliases[physical] = 'another-0'
  assert.equal(await manager.searchHistoryVersion(row, physical), undefined)
  delete aliases[physical]
  assert.equal(probes, 0)
  assert.equal(await manager.searchHistoryVersion(row, physical), undefined)
  assert.equal(probes, 1)
})

test('compressed session grep preserves UTF-16 and expires after one hour even across active searches', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const row = state()
  let reads = 0
  const grep = grepTool({
    listSessions: () => [row], getSessionState: () => row,
    searchHistoryVersion: async () => 'stable',
    getHistory: async () => {
      reads++
      return { total: 1, messages: [{ role: 'user', content: '中😀'.repeat(3000) + '\r\nitem \ud800é😀' }] }
    },
  })
  const first = await grep.execute(args, context)
  assert.ok(first.endsWith('item \ud800é😀'))
  for (const minutes of [8, 50, 1]) {
    t.mock.timers.tick(minutes * 60_000)
    assert.equal(await grep.execute(args, context), first)
    assert.equal(reads, 1)
  }
  t.mock.timers.tick(2 * 60_000)
  assert.equal(await grep.execute(args, context), first)
  assert.equal(reads, 2)
})

test('root session grep retries the logical read if deletion or replacement invalidated physical ownership', () =>
  withTempWorkspace(async workspace => {
    const store = new SqliteSessionStore(workspace)
    try {
      await store.init()
      const old = state(), id = old.sessionId
      const replacement = { ...old, physicalIdVersion: undefined }
      await store.createSessionLog(physicalSessionId(old), [{ role: 'user', content: 'item old' }])
      await store.createSessionLog(physicalSessionId(replacement), [{ role: 'user', content: 'item replacement' }])
      const manager = new SessionManager({ workspace, store, projectId: 'p' } as unknown as SessionManagerDeps)
      const sessionStates: Record<string, SessionState> = {}
      Object.assign(manager, { sessionStates })
      const original = manager.getHistory.bind(manager)
      for (const next of [undefined, replacement]) {
        sessionStates[id] = old
        const sources: (string | undefined)[] = []
        manager.getHistory = (...params) => {
          const physical = params[1]?.physicalId
          sources.push(physical)
          if (physical) {
            if (next) sessionStates[id] = next
            else delete sessionStates[id]
          }
          return original(...params)
        }
        const result = await grepTool(manager).execute(args, context)
        if (next) assert.match(result, /item replacement/)
        else assert.equal(result, 'No matches found')
        assert.deepEqual(sources, [physicalSessionId(old), undefined])
      }
    } finally { store.close() }
  }))

test('root session grep preserves stable ownership denials, uncertain versions and unrelated errors', async () => {
  const row = state()
  for (const stamp of ['stable', undefined, 'changed']) {
    const error = stamp === 'changed' ? new Error('storage failed') : new PhysicalHistoryOwnershipError()
    let probes = 0, reads = 0
    const grep = grepTool({
      listSessions: () => [row], getSessionState: () => row,
      searchHistoryVersion: async () => ++probes === 1 ? 'stable' : stamp,
      getHistory: async () => { reads++; throw error },
    })
    await assert.rejects(grep.execute(args, context), caught => caught === error)
    assert.equal(reads, 1)
    assert.equal(probes, stamp === 'changed' ? 1 : 2)
  }
})
