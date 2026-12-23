import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withTempWorkspace } from '../testing/workspace.ts'
import { invite, openIdentityStore, token } from './store.ts'
import { Accounts } from './accounts.ts'
import { testDevice } from './test-device.ts'

const origin = 'https://192.168.1.7:4567'
function fixture(home: string) {
  const db = openIdentityStore(home)
  let now = Date.now()
  const open = () => new Accounts(db, origin, () => [{id:'default', name:'Project'}], () => now)
  let accounts = open()
  function client(site = origin) {
    let cookie = ''
    let envelope: Record<string, unknown> = {}
    const post = async (action: string, data: Record<string, unknown> = {}) => {
      const result = await accounts.handle(action, data, cookie)
      if (data.signature) envelope = data
      if (result.cookies) cookie = result.cookies[0].split(';')[0]
      return result.body as Record<string, any>
    }
    const device = testDevice(site, post)
    return { ...device, post, status: () => post('status'), session: (touch=false) => accounts.admission(cookie, touch),
      last: () => envelope, enroll: (user: string) => device.signed('enroll', {ticket:invite(db,user),label:'desktop'}) }
  }
  return { db, client, restart: () => { accounts = open() }, advance: (ms:number) => { now += ms } }
}

test('invitation binds a non-exportable browser key; short sessions can renew or resume after restart', () => withTempWorkspace(async home => {
  const {db, client, advance, restart} = fixture(home)
  try {
    const a = client(), b = client()
    const oldTicket = invite(db, 'alice'), ticket = invite(db, 'alice')
    await assert.rejects(a.signed('enroll', {ticket:oldTicket,label:'test'}))
    assert.deepEqual(await a.signed('binding'), {bound:false})
    await assert.rejects(client('https://other.example').signed('enroll',{ticket,label:'test'}))
    await a.signed('enroll',{ticket,label:'test'})
    await assert.rejects(b.signed('enroll',{ticket,label:'test'}))
    assert.equal((await a.deviceKey()).privateKey.extractable, false)
    assert.equal((await a.status()).hasRecovery, false)
    assert.throws(() => invite(db, 'alice'))
    await a.post('subscribe',{id:'default',subscribed:true})
    const stream = a.session()!
    advance(31*60_000)
    assert.equal(a.session()?.renewal, undefined)
    assert.ok(a.session(true)?.renewal)
    advance(31*60_000)
    assert.equal(stream.live(), true)
    advance(31*60_000)
    assert.equal(stream.live(), false)
    restart()
    assert.equal((await a.signed('resume')).user, 'alice')
    assert.equal((await a.status()).projects[0].subscribed, true)
    const signed = a.last()
    await a.post('logout')
    assert.deepEqual(await a.signed('binding'), {bound:true})
    assert.equal(a.session(), undefined)
    await assert.rejects(a.post('resume', signed))
    await assert.rejects(b.signed('resume'))
    await a.signed('resume')
    await a.signed('revoke',{id:(await a.status()).devices[0].id})
    await assert.rejects(a.signed('resume'))
    await a.forgetDeviceKey()
    assert.equal(await a.hasDeviceKey(), false)
  } finally { db.close() }
}))

test('device pairing is scoped to the requested account, exact keys and live approving device', () => withTempWorkspace(async home => {
  const {db,client,advance} = fixture(home)
  try {
    const a = client(), b = client(), other = client(), c = client()
    await a.enroll('alice'); await other.enroll('bob')
    const {code} = await b.signed('request',{user:'alice',label:'laptop'})
    assert.match(code,/^\d{8}$/)
    await assert.rejects(other.post('lookup',{code}))
    const {id,label} = await a.post('lookup',{code})
    assert.equal(label,'laptop')
    await assert.rejects(other.signed('approve',{id}))
    await assert.rejects(b.signed('finish',{code}))
    await a.signed('approve',{id})
    await c.signed('request',{user:'alice',label:'tablet'})
    await assert.rejects(c.signed('finish',{code}))
    await b.signed('finish',{code})
    assert.equal(b.session()?.user,'alice')
    const devices = (await a.status()).devices
    assert.equal(devices.length,2)
    await assert.rejects(other.signed('revoke',{id:devices[0].id}))
    const pending = await c.signed('request',{user:'alice',label:'tablet'})
    await b.signed('approve', {id:(await b.post('lookup',pending)).id})
    const live = b.session()!
    await a.signed('revoke',{id:devices.find((d:{current:boolean})=>!d.current).id})
    assert.equal(live.live(),false)
    await assert.rejects(c.signed('finish',pending))
    advance(181_000)
    await assert.rejects(a.post('lookup',pending))
  } finally { db.close() }
}))

test('optional recovery is one-use and reissuance invalidates the previous code; verified local reset retires old bindings', () => withTempWorkspace(async home => {
  const {db, client} = fixture(home)
  try {
    const a = client(), b = client(), c = client()
    await a.enroll('alice')
    const recover = (recovery:string) => b.signed('recover',{user:'alice',label:'new',recovery})
    await assert.rejects(recover(token()))
    const old = await a.signed('rotateRecovery'), current = await a.signed('rotateRecovery')
    assert.equal((await a.status()).hasRecovery,true)
    await assert.rejects(recover(old.recovery))
    await recover(current.recovery)
    assert.equal(a.session(), undefined)
    await assert.rejects(a.signed('resume'))
    await assert.rejects(c.signed('recover',{user:'alice',recovery:current.recovery,label:'again'}))
    assert.equal((await b.status()).hasRecovery,false)
    const {recovery} = await b.signed('rotateRecovery')
    writeFileSync(join(home,'projects.json'),'{}')
    const cli = spawnSync(process.execPath,[fileURLToPath(new URL('./invite-cli.ts',import.meta.url)),home,'alice','--recover'],{input:'恢复 alice\n'})
    assert.notEqual(cli.status,0)
    assert.equal(b.session()?.user,'alice')
    assert.throws(()=>invite(db,'nobody','recover'))
    const ticket = invite(db,'alice','recover')
    assert.equal(b.session(),undefined)
    await assert.rejects(c.signed('recover',{user:'alice',recovery,label:'again'}))
    await c.signed('enroll',{ticket,label:'replacement'})
    assert.equal((await c.status()).devices.length,1)
    await assert.rejects(a.signed('enroll',{ticket,label:'old'}))
  } finally { db.close() }
}))

test('expired invitations, challenges and unfinished pairing never create a binding', () => withTempWorkspace(async home => {
  const {db, client, advance, restart} = fixture(home)
  try {
    const a = client(), b = client()
    await a.enroll('alice')
    const ticket = invite(db,'bob')
    advance(601_000)
    await assert.rejects(b.signed('enroll',{ticket,label:'late'}))
    const first = await b.signed('request',{user:'alice',label:'second'})
    const {id} = await a.post('lookup',first)
    await a.signed('approve',{id})
    advance(180_001)
    await assert.rejects(b.signed('finish',first))
    const next = await b.signed('request',{user:'alice',label:'second'})
    restart()
    await assert.rejects(a.post('lookup',next))
    const slow = testDevice(origin, async (action,data) => {
      const reply = await b.post(action, data)
      if (action === 'challenge') advance(60_001)
      return reply
    })
    await assert.rejects(slow.signed('request',{user:'alice',label:'slow'}))
    assert.equal((await a.status()).devices.length,1)
  } finally { db.close() }
}))
