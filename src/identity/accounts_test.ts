import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { TOTP } from 'otpauth'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { withTempWorkspace } from '../testing/workspace.ts'
import { invite, openIdentityStore, token } from './store.ts'
import { Accounts } from './accounts.ts'

const projects = () => [{ id: 'default', name: 'Test' }]
const jar = (cookies?: string[]) => cookies!.map(c => c.split(';')[0]).join('; ')

test('enrollment, restart, per-person subscriptions, recovery and live device revocation', () => withTempWorkspace(async home => {
  let now = Date.now()
  let db = openIdentityStore(home)
  const key = randomBytes(32)
  const open = () => new Accounts(db, key, 'https://192.168.1.7:4567', projects, () => now)
  let accounts = open()
  const call = (action: string, data = {}, cookie = '') => accounts.handle(action, data, cookie)
  const status = async (cookie: string) => (await call('status', {}, cookie)).body as {
    user?: string; bound?: string; devices: {id:string}[]; projects: {subscribed:boolean}[]; passkeys:boolean
  }
  async function create(user: string) {
    const ticket = invite(db, user)
    const { secret } = (await call('setup', { ticket })).body as {secret:string}
    await assert.rejects(call('setup', { ticket }))
    const code = () => new TOTP({ secret }).generate({ timestamp: now })
    const result = await call('enroll', { ticket, label: 'one', code: code() })
    assert.throws(() => invite(db, user))
    await assert.rejects(call('enroll', { ticket, label: 'another', code: code() }))
    assert.ok(result.cookies?.every(c => c.includes('HttpOnly; Secure; SameSite=Strict')))
    const { recovery } = result.body as {recovery:string}
    return { cookie: jar(result.cookies), recovery, code, secret }
  }
  try {
    await assert.rejects(call('setup', { ticket: token() }))
    const alice = await create('alice'), bob = await create('bob')
    const a = alice.cookie, b = bob.cookie
    assert.equal((await status(a)).passkeys, false)
    await assert.rejects(call('registerOptions', { code: alice.code() }, a))
    await assert.rejects(call('subscribe', { id: 'other', subscribed: true }, a))
    await call('subscribe', { id: 'default', subscribed: true }, a)
    assert.equal((await status(b)).projects[0].subscribed, false)
    await assert.rejects(call('revoke', { id: (await status(a)).devices[0].id }, b))
    const binding = () => ({ user: 'alice', recovery: alice.recovery, code: alice.code(), label: 'two' })
    await assert.rejects(call('bind', binding())) // same TOTP already consumed
    db.close()
    const bytes = readFileSync(join(home, 'identity', 'users.sqlite'))
    for (const raw of [alice.secret, alice.recovery, a.split(';')[0].split('=')[1]]) assert.ok(!bytes.includes(raw))
    db = openIdentityStore(home)
    accounts = open()
    now += 60_000
    await assert.rejects(call('bind', { ...binding(), recovery: bob.recovery }))
    await assert.rejects(call('bind', binding(), b))
    const second = jar((await call('bind', binding())).cookies)
    assert.equal((await status(second)).projects[0].subscribed, true)
    await call('logout', {}, second)
    assert.equal((await status(second)).user, undefined)
    await assert.rejects(call('subscribe', { id: 'default', subscribed: false }, second))
    const restored = jar([(second.split(';')[0]), ...(await call('resume', {}, second)).cookies!])
    assert.equal((await status(restored)).user, 'alice')
    await call('revoke', { id: (await status(a)).devices[0].id }, restored)
    assert.equal((await status(a)).bound, undefined)
    await assert.rejects(call('resume', {}, a))
    now += 3600_001
    assert.equal((await status(restored)).user, undefined)
    assert.equal((await status(restored)).bound, 'alice')
    now += 91 * 86400_000
    await assert.rejects(call('resume', {}, restored))
    const recovered = jar((await call('bind', binding())).cookies)
    assert.equal((await status(recovered)).user, 'alice')
  } finally { db.close() }
}))

test('tickets are instance-local, replaceable and expire; TOTP failure budget persists', () => withTempWorkspace(async home => {
  const db = openIdentityStore(home), other = openIdentityStore(join(home, 'other'))
  let now = Date.now()
  const open = (store = db) => new Accounts(store, Buffer.alloc(32, 7), 'https://shadow.example:8123', projects, () => now)
  try {
    const stale = invite(db, 'synthetic')
    const ticket = invite(db, 'synthetic')
    await assert.rejects(open().handle('setup', { ticket: stale }, ''))
    await assert.rejects(open(other).handle('setup', { ticket }, ''))
    const accounts = open()
    const { secret } = (await accounts.handle('setup', { ticket }, '')).body as {secret:string}
    const totp = new TOTP({ secret })
    const code = () => totp.generate({ timestamp: now })
    const { recovery } = (await accounts.handle('enroll', { ticket, code: code(), label: 'device' }, '')).body as {recovery:string}
    const bind = (value: string) => open().handle('bind', { user: 'synthetic', label: 'two', recovery, code: value }, '')
    now += 60_000
    for (let n = 0; n < 5; n++) await assert.rejects(bind('invalid'))
    await assert.rejects(bind(code()))
    now += 301_000
    assert.ok((await bind(code())).cookies)
    const expired = invite(other, 'synthetic')
    now += 601_000
    await assert.rejects(open(other).handle('setup', { ticket: expired }, ''))
  } finally { db.close(); other.close() }
}))

test('workbench renews an active session but does not renew a stream or resurrect a revoked binding', () => withTempWorkspace(async home => {
  let now = Date.now()
  const db = openIdentityStore(home)
  try {
    const accounts = new Accounts(db, randomBytes(32), 'https://team.example:8443', projects, () => now)
    const ticket = invite(db, 'member')
    const { secret } = (await accounts.handle('setup', { ticket }, '')).body as { secret: string }
    const code = new TOTP({secret}).generate({ timestamp: now })
    const first = jar((await accounts.handle('enroll', { ticket, label: 'browser', code }, '')).cookies)
    const stream = accounts.admission(first)!
    now += 31 * 60_000
    assert.equal(accounts.admission(first)?.renewal, undefined)
    assert.ok(accounts.admission(first, true)?.renewal)
    now += 30 * 60_000
    assert.equal(stream.live(), true)
    now += 31 * 60_000
    assert.equal(stream.live(), false)
    assert.equal(accounts.admission(first, true), undefined)
    const next = jar([first.split(';')[0], ...(await accounts.handle('resume', {}, first)).cookies!])
    const resumed = accounts.admission(next)!
    assert.equal(resumed.user, 'member')
    const id = db.prepare('SELECT id FROM devices').get()!.id
    await accounts.handle('revoke', {id}, next)
    assert.equal(resumed.live(), false)
    assert.equal(accounts.admission(next, true), undefined)
  } finally { db.close() }
}))
