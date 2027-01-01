import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync, constants } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { projectStoragePath } from '../utils/data-paths.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { InitiativeStore } from './store.ts'
import type { WorkRecord } from './work-contract.ts'

const note = (key = 'work:11111111-1111-4111-8111-111111111111'): WorkRecord => ({
  key, revision: 1, sequence: 1,
  definition: 'Keep current Work',
  origin: 'agent_interpretation', changedBy: 'web:owner', changedAt: '2026-10-01T00:00:00.000Z',
  title: 'Current Work', manager: 'web:owner', assignee: 'web:owner', assignmentRevision: 1, status: 'pending', dependencies: [],
  kind: 'task', summary: '', artifacts: [], basis: [],
})

test('current Work records, links and history survive reopen without legacy tables', async () => {
  await withTempWorkspace(async home => {
    const store = new InitiativeStore(home)
    try {
    store.saveWork(note(), 0, 'web:owner', 'created')
    store.linkWorkSession('web:owner', 'work:11111111-1111-4111-8111-111111111111')
    assert.throws(() => store.saveWork(note(), 0, 'web:owner', 'created'), /changed/)
    assert.throws(() => store.assertWorkReference('root'), /canonical Work key/)
    assert.throws(() => store.assertWorkReference('work:11111111-1111-4111-8111-111111111111', 'work:5e546683-5364-53e9-b8ae-d5d5402b9671'), /does not belong/)
    assert.equal(store.getSessionSummary('web:owner'), null)
    } finally { store.close() }
    const db = new DatabaseSync(projectStoragePath(home, 'work.sqlite'))
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 6)
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='initiatives'").get(), undefined)
    db.close()
    const reopened = new InitiativeStore(home)
    try {
      assert.deepEqual(reopened.workRecords(), [note()])
      assert.deepEqual(reopened.workSessionKeys('web:owner'), ['work:11111111-1111-4111-8111-111111111111'])
      assert.equal(reopened.workHistory('work:11111111-1111-4111-8111-111111111111').length, 1)
      assert.match(reopened.getSummary('work:11111111-1111-4111-8111-111111111111')!, /work:11111111-1111-4111-8111-111111111111/)
    } finally { reopened.close() }
  })
})

test('Work starts in a new database without importing or modifying initiatives.sqlite', async () => {
  await withTempWorkspace(async home => {
    const initial = new InitiativeStore(home)
    initial.close()
    const legacyPath = projectStoragePath(home, 'state', 'initiatives.sqlite')
    const legacy = new DatabaseSync(legacyPath)
    legacy.exec("CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('old Work'); PRAGMA user_version=6;")
    legacy.close()
    const before = readFileSync(legacyPath)
    const store = new InitiativeStore(home)
    try {
      assert.deepEqual(store.workRecords(), [])
      store.saveWork(note(), 0, 'web:owner', 'created')
    } finally { store.close() }
    assert.deepEqual(readFileSync(legacyPath), before)
  })
})

test('legacy Work databases fail explicitly without changing or deleting their data', async () => {
  await withTempWorkspace(async home => {
    const current = new InitiativeStore(home); current.close()
    const path = projectStoragePath(home, 'work.sqlite')
    const db = new DatabaseSync(path)
    db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('user data'); PRAGMA user_version=5;")
    db.close()
    const before = readFileSync(path)
    assert.throws(() => new InitiativeStore(home), /Unsupported Work database version.*preserve the file/)
    assert.deepEqual(readFileSync(path), before)
  })
})

test('engine authorizer only permits current Work tables and guarded writes', async () => {
  await withTempWorkspace(async home => {
    type Authorizer = (action: number, arg1: string | null, arg2: string | null, database: string | null) => number
    const prototype = DatabaseSync.prototype as unknown as { setAuthorizer: (callback: Authorizer) => void }
    const original = prototype.setAuthorizer
    let authorizer: Authorizer | undefined
    prototype.setAuthorizer = function (callback) { authorizer = callback; original.call(this, callback) }
    let store: InitiativeStore
    try { store = new InitiativeStore(home) } finally { prototype.setAuthorizer = original }
    try {
      const c = constants as unknown as Record<string, number>
      for (const operation of ['SQLITE_ATTACH', 'SQLITE_PRAGMA', 'SQLITE_CREATE_TABLE', 'SQLITE_DROP_TABLE', 'SQLITE_ALTER_TABLE', 'SQLITE_RECURSIVE']) {
        assert.equal(authorizer!(c[operation]!, null, null, null), c.SQLITE_DENY)
      }
      assert.equal(authorizer!(c.SQLITE_READ!, 'initiatives', 'title', 'main'), c.SQLITE_DENY)
      assert.equal(authorizer!(c.SQLITE_READ!, 'work_contracts', 'data', 'main'), c.SQLITE_OK)
      assert.equal(authorizer!(c.SQLITE_UPDATE!, 'work_contracts', 'data', 'main'), c.SQLITE_DENY)
      assert.equal(authorizer!(c.SQLITE_READ!, 'work_contracts', 'data', 'other'), c.SQLITE_DENY)
      assert.equal(authorizer!(c.SQLITE_FUNCTION!, null, 'load_extension', null), c.SQLITE_DENY)
    } finally { store!.close() }
  })
})

test('legacy Work identity is rejected without rewriting storage or granting topic authority', async () => {
  await withTempWorkspace(async home => {
    const current = new InitiativeStore(home)
    const canonical = note()
    try {
      current.saveWork(canonical, 0, 'web:owner', 'created')
      assert.deepEqual(current.workAuthority(canonical.key), { manager: 'web:owner', executor: 'web:owner', active: true })
      assert.throws(() => current.workAuthority('topic:web:owner'), /canonical Work key/)
    } finally { current.close() }
    const path = projectStoragePath(home, 'work.sqlite')
    const db = new DatabaseSync(path)
    const legacy = { ...canonical, key: 'initiative:retained', subject: { kind: 'initiative', initiativeId: 'retained' } }
    const raw = JSON.stringify(legacy)
    try {
      db.prepare('INSERT INTO work_contracts (id,sequence,data) VALUES (?,1,?)').run(legacy.key, raw)
      db.exec("CREATE TABLE initiatives(value TEXT); INSERT INTO initiatives VALUES ('untouched archive');")
    } finally { db.close() }
    assert.throws(() => new InitiativeStore(home), /canonical Work key/)
    const check = new DatabaseSync(path)
    try {
      assert.equal(check.prepare('SELECT data FROM work_contracts WHERE id=?').get(legacy.key)!.data, raw)
      assert.equal(check.prepare('SELECT value FROM initiatives').get()!.value, 'untouched archive')
    } finally { check.close() }
  })
})

test('fresh and existing v6 notification ledgers use partial indexes in delivery order', async () => withTempWorkspace(async home => {
  new InitiativeStore(home).close()
  const db = new DatabaseSync(projectStoragePath(home, 'work.sqlite'))
  const checkPlans = () => {
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 6)
    const indexes = db.prepare('PRAGMA index_list(work_notifications)').all()
    for (const [index, target] of [['work_notifications_pending', ''], ['work_notifications_target_pending', 'manager']]) {
      assert.equal(indexes.find(row => row.name === index)?.partial, 1)
      const query = `SELECT data FROM work_notifications WHERE pending=1${target ? ' AND target=?' : ''} ORDER BY rowid`
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(target ? [target] : [])).map(row => row.detail).join('\n')
      assert.match(plan, new RegExp(`SEARCH work_notifications USING INDEX ${index} `))
      assert.doesNotMatch(plan, /TEMP B-TREE/)
    }
  }
  try {
    checkPlans()
    // Simulate a populated v6 ledger from before the indexes were introduced.
    db.exec('DROP INDEX work_notifications_pending; DROP INDEX work_notifications_target_pending;')
    const insert = db.prepare('INSERT INTO work_notifications (id,target,pending,data) VALUES (?,?,?,?)')
    for (const [id, target] of [['z', 'manager'], ['old', 'manager'], ['m', 'another'], ['a', 'manager']]) {
      insert.run(id, target, id === 'old' ? 0 : 1, JSON.stringify({ id, target, kind: 'blocked' }))
    }
    const history = db.prepare('SELECT rowid,* FROM work_notifications ORDER BY rowid')
    const before = history.all()
    const store = new InitiativeStore(home)
    try {
      checkPlans()
      assert.deepEqual(history.all(), before)
      assert.deepEqual(store.pendingWorkNotifications().map(n => n.id), ['z', 'm', 'a'])
      assert.deepEqual(store.pendingWorkNotifications('manager').map(n => n.id), ['z', 'a'])
      assert.deepEqual(store.pendingWorkNotifications('missing'), [])
      store.settleWorkNotifications(['z'])
      assert.deepEqual(store.pendingWorkNotifications().map(n => n.id), ['m', 'a'])
      assert.deepEqual(store.pendingWorkNotifications('manager').map(n => n.id), ['a'])
      assert.equal(history.all().length, before.length)
    } finally { store.close() }
  } finally { db.close() }
}))
