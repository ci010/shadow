import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'
import { runTeam, teamGuard, TeamReadOnly } from './team.ts'
import type { SessionState, SessionStore } from '../sessions/session-store.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'

function fixture(home: string) {
  const db = openIdentityStore(home)
  db.exec(`INSERT INTO users(user) VALUES ('zoe'),('amy');
    INSERT INTO subscriptions VALUES ('amy','p')`)
  return db
}

function legacy(db: DatabaseSync, version: number) {
  db.exec(`ALTER TABLE users ADD COLUMN seed TEXT DEFAULT 'legacy';
    ALTER TABLE users ADD COLUMN keys TEXT DEFAULT '[]';
    ALTER TABLE users ADD COLUMN lastStep INTEGER;
    ALTER TABLE users ADD COLUMN failures INTEGER;
    ALTER TABLE users ADD COLUMN untilMs INTEGER;
    UPDATE users SET recovery='legacy';
    DROP TABLE devices; DROP TABLE invitations;
    CREATE TABLE devices(id TEXT,hash TEXT); INSERT INTO devices VALUES('old','legacy');
    CREATE TABLE invitations(user TEXT); INSERT INTO invitations VALUES('pending');
    PRAGMA user_version=${version}`)
}

test('v2 migration preserves team attribution, enrollment order and preferences but retires credentials', () => withTempWorkspace(async home => {
  const db = fixture(home), team = new TeamStore(db)
  team.enable('zoe')
  team.claim('p','web:one','amy')
  team.update('p','amy',{sessionId:'web:one',following:true})
  legacy(db, 2)
  db.close()
  const reopened = openIdentityStore(home)
  try {
    const state = new TeamStore(reopened).state('p','amy')
    assert.equal(state.initialUser,'zoe')
    assert.equal(state.owners['web:one'],'amy')
    assert.equal(state.personal['web:one'].following,true)
    assert.deepEqual(reopened.prepare('SELECT * FROM users ORDER BY rowid').all().map(r => ({...r})),
      [{user:'zoe',recovery:null},{user:'amy',recovery:null}])
    for (const table of ['devices','invitations']) assert.equal(reopened.prepare(`SELECT 1 FROM ${table}`).get(), undefined)
  } finally { reopened.close() }
}))

test('failed migration rolls back; retry and repeated open preserve v1 data and default to portal', () => withTempWorkspace(async home => {
  let db = fixture(home)
  legacy(db, 1)
  db.exec(`DROP TABLE team_settings; DROP TABLE team_owners;`)
  db.close()
  assert.throws(() => openIdentityStore(home), /team_personal already exists/)
  db = new DatabaseSync(join(home, 'identity', 'users.sqlite'))
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1)
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('team_settings','team_owners')").get(), undefined)
    db.exec('DROP TABLE team_personal')
  } finally { db.close() }
  for (let i = 0; i < 2; i++) {
    db = openIdentityStore(home)
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 5)
      assert.equal(db.prepare('SELECT user FROM subscriptions').get()?.user, 'amy')
      assert.equal(new TeamStore(db).initial(), undefined)
    } finally { db.close() }
  }
}))

test('claims are immutable and project-local; legacy import is atomic and only fills gaps', () => withTempWorkspace(async home => {
  const db = fixture(home), team = new TeamStore(db)
  try {
    team.enable('zoe')
    assert.equal(team.owner('p', 'a'), undefined)
    assert.equal(team.isMember('p', 'a'), false)
    assert.throws(() => team.claim('p', 'a', 'missing'))
    team.claim('p', 'a', 'amy')
    team.claim('p', 'a', 'amy')
    assert.throws(() => team.claim('p', 'a', 'zoe'))
    assert.throws(() => team.recordLegacy('p', ['b', '']))
    assert.equal(team.owner('p', 'b'), undefined)
    team.recordLegacy('p', ['a', 'b', 'b'])
    team.recordLegacy('q', ['a'])
    assert.equal(team.isMember('p', 'a'), true)
    assert.equal(team.isMember('q', 'a'), false)
    team.claim('p', 'b', 'zoe')
    assert.equal(team.isMember('p', 'b'), false)
    assert.throws(() => team.claim('p', 'b', 'amy'))
    assert.equal(team.owner('q', 'a'), 'zoe')
    assert.deepEqual(team.state('p', 'amy'), { user: 'amy', initialUser: 'zoe', owners: { a: 'amy', b: 'zoe' }, personal: {} })
  } finally { db.close() }
}))

test('strict personal patches preserve omitted fields and isolate users and projects', () => withTempWorkspace(async home => {
  const db = fixture(home), team = new TeamStore(db)
  try {
    team.enable('zoe')
    for (const patch of [null, [], {}, { following: true }, { sessionId: 's' }, { sessionId: '', readAt: 0 },
      { sessionId: 's', following: 1 }, { sessionId: 's', following: true, user: 'amy' },
      ...[-1, 0.5, Infinity, 2 ** 53, '1', null, undefined].map(readAt => ({ sessionId: 's', readAt }))]) {
      assert.throws(() => team.update('p', 'zoe', patch))
    }
    team.update('p', 'zoe', { sessionId: 's', following: true })
    team.update('p', 'zoe', { sessionId: 's', readAt: 0 })
    team.update('p', 'zoe', { sessionId: 's', following: false })
    assert.deepEqual(team.state('p', 'zoe').personal, { s: { readAt: 0, following: false } })
    assert.deepEqual(team.state('q', 'zoe').personal, {})
    assert.deepEqual(team.state('p', 'amy').personal, {})
    assert.equal(team.owner('p', 's'), undefined)
  } finally { db.close() }
}))

test('origin persists independently of owner for local Web and member execution children', () => withTempWorkspace(async home => {
  const db = fixture(home), team = new TeamStore(db)
  const members = ['web:chat-new', 'task:child-1', 'virtual:general-child-2']
  try {
    team.enable('zoe')
    for (const id of members) team.claim('p', id, 'zoe')
    team.recordLegacy('p', ['web:chat-local', 'web:chat-new'])
  } finally { db.close() }
  const reopened = openIdentityStore(home), store = new TeamStore(reopened)
  try {
    assert.equal(store.owner('p', 'web:chat-local'), 'zoe')
    assert.equal(store.isMember('p', 'web:chat-local'), false)
    for (const id of members) {
      assert.equal(store.owner('p', id), 'zoe')
      assert.equal(store.isMember('p', id), true)
    }
  } finally { reopened.close() }
}))

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: startup restores execution reports without rewriting sessions or changing principals`, () => withTempWorkspace(async home => {
    const db = fixture(home), team = new TeamStore(db)
    const disk: SessionStore = new Store(join(home, 'sessions'))
    try {
      team.enable('zoe')
      team.claim('p', 'web:member', 'amy')
      team.claim('p', 'task:conflict', 'amy')
      await disk.init()
      const root: SessionState = { sessionId: 'web:root', projectId: 'p', segmentIndex: 0 }
      const task: SessionState = { ...root, sessionId: 'virtual:task', mode: 'task', parentSessionId: root.sessionId,
        parent: { id: root.sessionId, physicalId: 'physical' } }
      const call: SessionState = { ...root, sessionId: 'call:nested', mode: 'call', parentSessionId: task.sessionId }
      for (const state of [call, task, root, { ...root, sessionId: 'web:member' },
        { ...call, sessionId: 'call:member', parentSessionId: 'web:member' },
        { ...call, sessionId: 'call:blocked', parentSessionId: 'task:conflict' },
        { ...task, sessionId: 'task:conflict' }]) await disk.saveState(state.sessionId, state)
      const states = await disk.listAllStates()
      const before = structuredClone(states)
      runTeam(team, 'zoe', () => assert.throws(() => teamGuard('p', root.sessionId, task.sessionId), TeamReadOnly))
      for (let i = 0; i < 2; i++) team.recordLegacySessions('p', Store === JsonlSessionStore ? { jsonl: states } : { sqlite: states })
      assert.deepEqual(states, before)
      assert.deepEqual(await disk.listAllStates(), before)
      runTeam(team, 'amy', () => {
        teamGuard('p', root.sessionId, task.sessionId)
        teamGuard('p', task.sessionId, call.sessionId)
        teamGuard('p', 'web:member', 'call:member')
        assert.throws(() => teamGuard('p', root.sessionId, 'call:member'), TeamReadOnly)
        assert.throws(() => teamGuard('p', task.sessionId, 'virtual:unknown'), TeamReadOnly)
        assert.throws(() => teamGuard('p', root.sessionId), TeamReadOnly)
      })
      assert.equal(team.owner('p', call.sessionId), 'zoe')
      assert.equal(team.isMember('p', call.sessionId), false)
      assert.equal(team.isMember('p', 'call:member'), true)
      assert.equal(team.owner('p', 'task:conflict'), 'amy')
      assert.equal(team.owner('p', 'call:blocked'), undefined)
    } finally { disk.close?.(); db.close() }
  }))
}

test('legacy attribution rejects ambiguous, disconnected and non-execution lineage', () => withTempWorkspace(async home => {
  const db = fixture(home), team = new TeamStore(db)
  try {
    team.enable('zoe')
    const root: SessionState = { sessionId: 'web:root', projectId: 'p', segmentIndex: 0 }
    const child: SessionState = { ...root, sessionId: 'virtual:child', mode: 'task', parentSessionId: root.sessionId }
    const leaf: SessionState = { ...child, sessionId: 'call:leaf', mode: 'call', parentSessionId: child.sessionId }
    for (const patch of [{ projectId: 'q' }, { automation: {} }, { statePersistence: {} }, { automaticWork: {} },
      { serviceGeneration: 'bot' }, { channelSource: {} }, { channelBoundary: {} }, { mode: 'session' },
      { parentSessionId: leaf.sessionId }, { parent: { id: root.sessionId, index: 0 } },
      { parentSessionId: undefined, parent: { id: root.sessionId }, workspaceRoot: root.sessionId, reportTo: root.sessionId }]) {
      team.recordLegacySessions('p', { jsonl: { [root.sessionId]: root, [child.sessionId]: { ...child, ...patch } as SessionState, [leaf.sessionId]: leaf } })
      assert.equal(team.owner('p', child.sessionId), undefined)
      assert.equal(team.owner('p', leaf.sessionId), undefined)
    }
    team.recordLegacySessions('p', { jsonl: { [root.sessionId]: root }, sqlite: { [child.sessionId]: child } })
    team.recordLegacySessions('p', { jsonl: { [root.sessionId]: root, [child.sessionId]: child },
      sqlite: { [child.sessionId]: { ...child, parentSessionId: 'web:other' } } })
    assert.equal(team.owner('p', child.sessionId), undefined)
  } finally { db.close() }
}))
