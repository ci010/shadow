import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { initializeNewTeam } from './initialize.ts'
import { openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'

const request = (home: string, user = 'amy') => ({ home, user, confirmation: `确认开通方案C ${user}` })

test('new Main requires explicit confirmation and never replaces its first member', () => withTempWorkspace(async home => {
  assert.throws(() => initializeNewTeam({ ...request(home), confirmation: '确认开通方案C bob' }))
  assert.throws(() => initializeNewTeam(request(home, 'INVALID')))
  assert.deepEqual(readdirSync(home), [])
  initializeNewTeam(request(home))
  assert.throws(() => initializeNewTeam(request(home, 'bob')))
  const db = openIdentityStore(home)
  try {
    assert.equal(new TeamStore(db).initial(), 'amy')
    assert.deepEqual(db.prepare('SELECT user FROM users').all().map(row => row.user), ['amy'])
  } finally { db.close() }
}))

test('existing data or portal-only accounts are never upgraded by wizard consent', () => withTempWorkspace(async home => {
  const db = openIdentityStore(home)
  try {
    db.prepare('INSERT INTO users(user) VALUES(?)').run('amy')
    assert.throws(() => initializeNewTeam(request(home)))
    assert.equal(new TeamStore(db).initial(), undefined)
  } finally { db.close() }
  await withTempWorkspace(async legacy => {
    writeFileSync(join(legacy, 'projects.json'), '{}')
    assert.throws(() => initializeNewTeam(request(legacy)))
    assert.deepEqual(readdirSync(legacy), ['projects.json'])
  })
}))
