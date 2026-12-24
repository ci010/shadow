import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import type { ApprovedNodeV1 } from '../cluster/contracts.ts'
import type { MainCluster } from '../cluster/main-cluster.ts'
import type { DirectDeviceUi } from '../cluster/direct-device-ui.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { Accounts } from './accounts.ts'
import { bootstrapIdentity, migrateLegacyChildren } from './bootstrap.ts'
import { desktopIdentityPlugin } from './desktop.ts'
import { MemberDevices } from './member-devices.ts'
import { invite, openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'
import { testDevice } from './test-device.ts'

const origin = 'https://fixture.test:4567'
const old: ApprovedNodeV1 = { version: 1, state: 'approved', deviceId: 'old-device', nodeId: 'old',
  credentialId: 'old-credential', deviceIdentityFingerprint: 'fingerprint', devicePublicKey: 'public',
  displayName: 'old computer', approvedAt: '2025-05-01T00:00:00Z' }
function host(team: TeamStore, nodes: object[] = [old]) {
  const cluster = { registry: { listNodes: () => nodes } } as unknown as MainCluster
  const devices = new MemberDevices(team, () => cluster, () => null)
  const accounts = new Accounts(team.db, origin, () => [], Date.now, devices)
  const direct = { hasCredential: (req: Request) => req.headers.has('child'), admittedNode: () => old } as unknown as DirectDeviceUi
  const app = new Hono()
  desktopIdentityPlugin(() => true, direct, { team, devices, accounts })(app)
  const state = async (child = false) => (await app.request('/api/team', { headers: child ? { child: '1' } : {} })).json()
  return { devices, accounts, state }
}

test('unclaimed admin invitation is not ownership; failed bootstrap rolls back and an empty snapshot is final', () => withTempWorkspace(async home => {
  let db = openIdentityStore(home)
  invite(db, 'admin')
  db.exec(`DROP TABLE legacy_children; DROP TABLE default_owner; DROP TABLE profiles;
    DROP TABLE portal_tickets; DROP TABLE portal_only; DROP TABLE legacy_reads; PRAGMA user_version=4;
    CREATE TRIGGER fail BEFORE INSERT ON team_settings BEGIN SELECT RAISE(ABORT,'test'); END`)
  db.close()
  assert.throws(() => bootstrapIdentity(home), /test/)
  db = openIdentityStore(home)
  assert.equal(db.prepare('SELECT 1 FROM users').get(), undefined)
  assert.equal(db.prepare('SELECT user FROM invitations').get()?.user, 'admin')
  db.exec('DROP TRIGGER fail')
  db.close()
  const team = bootstrapIdentity(home)
  try {
    assert.equal(team.initial(), 'admin')
    assert.equal(team.db.prepare('SELECT user FROM invitations').get(), undefined)
    migrateLegacyChildren(host(team, []).devices)
    const { devices } = host(team)
    migrateLegacyChildren(devices)
    assert.deepEqual(devices.list(), {})
  } finally { team.db.close() }
}))

test('default owner and approved legacy computers migrate once; unlink and new devices survive restart unchanged', () => withTempWorkspace(async home => {
  const team = bootstrapIdentity(home)
  const nodes = [old, { ...old, nodeId: 'no-key', devicePublicKey: undefined },
    { ...old, nodeId: 'revoked', state: 'revoked' }, { ...old, nodeId: 'pending', state: 'pending' }]
  try {
    assert.equal(team.initial(), 'admin')
    assert.deepEqual(team.profile('admin'), { displayName: 'admin', completed: false })
    const { devices, accounts, state } = host(team, nodes)
    team.db.exec(`CREATE TRIGGER fail BEFORE INSERT ON legacy_children BEGIN SELECT RAISE(ABORT,'test'); END`)
    assert.throws(() => migrateLegacyChildren(devices), /test/)
    assert.deepEqual(devices.list(), {})
    team.db.exec('DROP TRIGGER fail')
    migrateLegacyChildren(devices)
    const actor = devices.child(old)!
    migrateLegacyChildren(devices)
    assert.deepEqual(devices.child(old), actor)
    assert.deepEqual(devices.list(), { old: 'admin' })
    for (const field of ['credentialId', 'deviceIdentityFingerprint', 'deviceId', 'nodeId']) {
      assert.equal(devices.child({ ...old, [field]: 'changed' }), undefined)
    }
    const main = await state(), child = await state(true)
    assert.deepEqual(main.legacyChildren, [{ ...actor, node: 'old', label: 'old computer' }])
    assert.deepEqual(main.portalUsers, [])
    assert.equal(main.legacyOwner, true)
    assert.equal(child.initialUser, 'admin')
    assert.equal(child.legacyOwner, true)
    assert.equal(child.legacyChildren, undefined)
    assert.equal(child.portalUsers, undefined)
    await accounts.desktop('revoke', { id: actor.id }, devices.main())
    assert.equal(devices.active(actor), false)
    assert.equal(devices.legacyOwner(actor), false)
  } finally { team.db.close() }
  const reopened = bootstrapIdentity(home)
  try {
    const { devices } = host(reopened, [...nodes, { ...old, nodeId: 'new' }])
    migrateLegacyChildren(devices)
    assert.deepEqual(devices.list(), {})
    assert.deepEqual(reopened.displayNames(), { admin: 'admin' })
  } finally { reopened.db.close() }
}))

test('existing teams, including teams led by admin, never adopt unassociated nodes or old preferences', () => withTempWorkspace(async home => {
  const db = openIdentityStore(home)
  db.exec(`INSERT INTO users(user) VALUES('admin'),('amy');
    INSERT INTO child_members VALUES('child:original','amy','old','old-device','fingerprint','old-credential','offer')`)
  const original = new TeamStore(db)
  original.enable('admin')
  original.claim('p', 'web:1', 'amy')
  db.close()
  const team = bootstrapIdentity(home)
  try {
    const { devices } = host(team, [old, { ...old, nodeId: 'other' }])
    migrateLegacyChildren(devices)
    assert.deepEqual(devices.list(), { old: 'amy' })
    assert.equal(devices.child(old)?.id, 'child:original')
    team.migrateLegacyReads('p', () => assert.fail('existing teams must not import shared progress'))
    assert.equal(devices.legacyOwner(devices.main()), false)
    assert.equal(devices.legacyOwner(devices.child(old)!), false)
    assert.deepEqual(team.profile('admin'), { displayName: 'admin', completed: true })
    assert.deepEqual(team.displayNames(), { admin: 'admin', amy: 'amy' })
    team.recordLegacy('p', ['web:1'])
    assert.equal(team.owner('p', 'web:1'), 'amy')
  } finally { team.db.close() }
}))

test('portal-only admin and outstanding tickets keep account access but require individual Main admission', () => withTempWorkspace(async home => {
  const db = openIdentityStore(home)
  let accounts = new Accounts(db, origin, () => [])
  function browser() {
    let cookie = ''
    const post = async (action: string, data = {}) => {
      const result = await accounts.handle(action, data, cookie)
      if (result.cookies) cookie = result.cookies[0].split(';')[0]
      return result.body as Record<string, any>
    }
    return { ...testDevice(origin, post), post }
  }
  const a = browser(), b = browser()
  await a.signed('enroll', { ticket: invite(db, 'admin'), label: 'existing' })
  const ticket = invite(db, 'pending')
  db.close()
  const team = bootstrapIdentity(home)
  try {
    const fixture = host(team)
    accounts = fixture.accounts
    const { devices, state } = fixture
    migrateLegacyChildren(devices)
    assert.equal(team.initial(), 'admin-2')
    await b.signed('enroll', { ticket, label: 'new' })
    assert.deepEqual((await state()).portalUsers, ['admin', 'pending'])
    assert.deepEqual(team.displayNames(), { 'admin-2': 'admin-2' })
    assert.equal((await a.post('status')).portalOnly, true)
    assert.deepEqual((await a.post('status')).displayNames, { admin: 'admin' })
    await assert.rejects(a.signed('childOffer'))
    await assert.rejects(a.signed('admit', { user: 'admin' }))
    await assert.rejects(accounts.desktop('admit', { user: 'admin' }, devices.child(old)!))
    const c = browser()
    const { code } = await c.signed('request', { user: 'admin', label: 'other' })
    const { id } = await a.post('lookup', { code })
    await a.signed('approve', { id })
    await c.signed('finish', { code })
    assert.equal((await c.post('status')).portalOnly, true)
    await accounts.desktop('admit', { user: 'admin' }, devices.main())
    assert.equal((await a.post('status')).portalOnly, false)
    assert.equal((await b.post('status')).portalOnly, true)
    assert.equal(team.initial(), 'admin-2')
  } finally { team.db.close() }
  const reopened = bootstrapIdentity(home)
  try {
    assert.equal(reopened.admitted('admin'), true)
    assert.deepEqual(reopened.portalUsers(), ['pending'])
  } finally { reopened.db.close() }
}))

test('signed browser and desktop edit only their own display name; session ownership stays stable', () => withTempWorkspace(async home => {
  const team = bootstrapIdentity(home)
  try {
    const { devices, accounts, state } = host(team)
    team.recordLegacy('p', ['web:old'])
    let cookie = ''
    const browser = testDevice(origin, async (action, data = {}) => {
      const result = await accounts.handle(action, data, cookie)
      if (result.cookies) cookie = result.cookies[0].split(';')[0]
      return result.body
    })
    await browser.signed('enroll', { ticket: invite(team.db, 'amy'), label: 'browser' })
    assert.deepEqual(team.profile('amy'), { displayName: 'amy', completed: true })
    await assert.rejects(accounts.handle('profile', { displayName: 'Amy' }, cookie))
    await assert.rejects(browser.signed('profile', { user: 'admin', displayName: 'Amy' }))
    for (const displayName of ['', ' ', ' a', 'a\n', '\u202e', 'x\0', 'x'.repeat(33), 'ＡＤＭＩＮ', 'Admin', 10]) {
      await assert.rejects(browser.signed('profile', { displayName }))
    }
    const profile = { displayName: '李小明', completed: true }
    assert.deepEqual(await browser.signed('profile', { displayName: '李小明' }), { profile })
    await assert.rejects(accounts.desktop('profile', { displayName: '李小明' }, devices.main()))
    await assert.rejects(accounts.desktop('profile', { user: 'amy', displayName: 'Bob' }, devices.main()))
    await accounts.desktop('profile', { displayName: 'Bob' }, devices.main())
    assert.throws(() => invite(team.db, 'bob'))
    assert.deepEqual((await state()).displayNames, { admin: 'Bob', amy: '李小明' })
    assert.deepEqual((await state()).profile, { displayName: 'Bob', completed: true })
    assert.equal(team.owner('p', 'web:old'), 'admin')
  } finally { team.db.close() }
  const reopened = bootstrapIdentity(home)
  try { assert.deepEqual(reopened.displayNames(), { admin: 'Bob', amy: '李小明' }) } finally { reopened.db.close() }
}))

test('legacy read progress imports once per project for the owner, atomically and monotonically', () => withTempWorkspace(async home => {
  const team = bootstrapIdentity(home)
  const at = '2026-01-01T00:00:00.123Z', readAt = Date.parse(at)
  try {
    team.db.exec("INSERT INTO users(user) VALUES('amy')")
    team.update('p', 'admin', { sessionId: 'ahead', readAt: readAt + 1, following: true })
    team.update('p', 'admin', { sessionId: 'behind', readAt: readAt - 1, following: false })
    team.update('p', 'admin', { sessionId: 'unset', following: true })
    assert.throws(() => team.migrateLegacyReads('p', () => { throw new Error('snapshot unavailable') }), /snapshot unavailable/)
    team.migrateLegacyReads('p', () => new Map([
      ['ahead', at], ['behind', at], ['unset', at], ['web:old', at], ['', at], ['bad\0id', at],
      ['invalid', 'not a date'], ['normalized', '2026-02-31T00:00:00.000Z'], ['negative', '1969-01-01T00:00:00.000Z'],
    ]))
    assert.deepEqual(team.state('p', 'admin').personal, {
      ahead: { readAt: readAt + 1, following: true }, behind: { readAt, following: false },
      unset: { readAt, following: true }, 'web:old': { readAt },
    })
    assert.deepEqual(team.state('p', 'amy').personal, {})
    team.migrateLegacyReads('empty', () => new Map())
  } finally { team.db.close() }
  const reopened = bootstrapIdentity(home)
  try {
    for (const project of ['p', 'empty']) reopened.migrateLegacyReads(project, () => assert.fail('must not reread phone progress'))
    reopened.migrateLegacyReads('q', () => new Map([['ahead', at]]))
    assert.deepEqual(reopened.state('q', 'admin').personal, { ahead: { readAt } })
    assert.equal(reopened.state('p', 'admin').personal.ahead.readAt, readAt + 1)
  } finally { reopened.db.close() }
}))
