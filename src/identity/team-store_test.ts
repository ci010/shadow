import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { withTempWorkspace } from '../testing/workspace.ts'
import { openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'

function fixture(home: string) {
  const db = openIdentityStore(home)
  db.exec(`INSERT INTO users(user,seed,recovery,lastStep) VALUES ('zoe','','',1),('amy','','',2);
    INSERT INTO subscriptions VALUES ('amy','p')`)
  return db
}

test('failed migration rolls back; retry and repeated open preserve v1 data and default to portal', () => withTempWorkspace(async home => {
  let db = fixture(home)
  db.exec(`DROP TABLE team_settings; DROP TABLE team_owners; PRAGMA user_version=1`)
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
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2)
      assert.equal(db.prepare('SELECT user FROM subscriptions').get()?.user, 'amy')
      assert.equal(new TeamStore(db).initial(), undefined)
    } finally { db.close() }
  }
}))

test('only first enrolled account can enable once, never by piped confirmation', () => withTempWorkspace(async home => {
  const db = fixture(home), team = new TeamStore(db)
  try {
    writeFileSync(join(home, 'projects.json'), '{}')
    const cli = fileURLToPath(new URL('./team-enable-cli.ts', import.meta.url))
    const result = spawnSync(process.execPath, [cli, home, 'zoe'], { input: '确认开通方案C zoe\n', encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /私密终端/)
    assert.throws(() => team.enable('missing'))
    assert.throws(() => team.enable('amy'))
    assert.equal(team.initial(), undefined)
    assert.throws(() => team.claim('p', 's', 'zoe'))
    assert.throws(() => team.recordLegacy('p', ['s']))
    assert.throws(() => team.update('p', 'zoe', { sessionId: 's', following: true }))
    assert.throws(() => team.state('p', 'zoe'))
    team.enable('zoe')
    assert.throws(() => team.enable('zoe'))
    assert.throws(() => team.enable('amy'))
  } finally { db.close() }
  const reopened = openIdentityStore(home)
  try { assert.equal(new TeamStore(reopened).initial(), 'zoe') } finally { reopened.close() }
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
