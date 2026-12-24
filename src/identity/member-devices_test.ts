import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import { withTempWorkspace } from '../testing/workspace.ts'
import { Accounts } from './accounts.ts'
import { testDevice } from './test-device.ts'
import { TeamStore } from './team-store.ts'
import { openIdentityStore } from './store.ts'
import { MemberDevices } from './member-devices.ts'
import { createMainCluster, type MainCluster } from '../cluster/main-cluster.ts'
import { InMemoryRegistrySnapshotAdapter } from '../cluster/persistence.ts'
import { devicePublicKeyFingerprint, encodeBase64Url } from '../cluster/device-challenge.ts'

test('desktop approval links a browser without creating a node; browser can privately initiate a Child request', () => withTempWorkspace(async root => {
  const db = openIdentityStore(root)
  db.exec("INSERT INTO users(user) VALUES('amy')")
  const team = new TeamStore(db)
  team.enable('amy')
  const devices: MemberDevices = new MemberDevices(team, () => cluster, () => 'http://127.0.0.1:3124')
  const adapter = new InMemoryRegistrySnapshotAdapter()
  const cluster: MainCluster = await createMainCluster({ members: devices, snapshotAdapter: adapter,
    authorizeOfferCreation: () => true, clientKey: () => 'synthetic',
    localHello: { protocolMajor: 1, protocolMinor: 0, implementationVersion: 'test', features: [] } })
  try {
    const app = new Hono()
    for (const plugin of cluster.plugins) plugin(app)
    const origin = 'https://example.test:3456'
    const accounts = new Accounts(db, origin, () => [], Date.now, devices)
    let cookie = ''
    const browser = testDevice(origin, async (action, data = {}) => {
      const result = await accounts.handle(action, data, cookie)
      if (result.cookies) cookie = result.cookies[0].split(';')[0]
      return result.body
    })
    const { code } = await browser.signed('request', {user:'amy',label:'mobile'})
    const checked = await accounts.desktop('lookup', {code}, devices.main()) as {id:string}
    await accounts.desktop('approve', {id:checked.id}, devices.main())
    await browser.signed('finish', {code})
    assert.equal(cluster.registry.listNodes().length, 0)
    assert.equal(cluster.registry.getPending().length, 0)
    await assert.rejects(accounts.handle('childOffer', {}, cookie))
    await assert.rejects(browser.signed('memberOffer'))
    await assert.rejects(browser.signed('childOffer', {user:'someone'}))
    const invitation = (await browser.signed('childOffer')).invitation
    const offer = JSON.parse(Buffer.from(invitation.slice('shadow-child:v1:'.length),'base64').toString())
    assert.deepEqual(offer.member, {kind:'existing',user:'amy'})
    const member = {kind:'new', user:'bob'} as const
    const post = (path:string, body:object) => app.request(path, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
    const fresh = await (await post('/pair/v1/offers', {})).json()
    const key = new Uint8Array(32).fill(9), fp = await devicePublicKeyFingerprint(key)
    const payload = {version:1,offerId:fresh.offerId,pin:fresh.pin,deviceId:'d',nodeId:'n',credentialId:'c',pendingId:'p',
      deviceIdentityFingerprint:fp,devicePublicKey:encodeBase64Url(key),displayName:'child',member}
    assert.equal((await post('/pair/v1/present', payload)).status,202)
    const save = adapter.save.bind(adapter)
    adapter.save = async () => { throw new Error('synthetic I/O failure') }
    await assert.rejects(cluster.approve({pendingId:'p',credentialId:'c',member,expectedDeviceIdentityFingerprint:fp}))
    assert.equal(db.prepare("SELECT 1 FROM users WHERE user='bob'").get(),undefined)
    assert.equal(db.prepare('SELECT 1 FROM child_members').get(),undefined)
    adapter.save = save
    assert.equal((await post('/nodes/v1/pending/p/reject',{expectedDeviceIdentityFingerprint:fp})).status,200)
    devices.settle()
    assert.equal(db.prepare('SELECT 1 FROM child_approvals').get(),undefined)
    assert.equal(db.prepare("SELECT 1 FROM users WHERE user='bob'").get(),undefined)
    const id = accounts.admission(cookie)!.id
    await accounts.desktop('revoke',{id},devices.main())
    assert.equal(accounts.admission(cookie),undefined)
    assert.notEqual((await post('/pair/v1/present', {...payload, offerId:offer.offerId, pin:offer.pin, member:offer.member})).status,202)

    // The inviter can unlink after Main's decision but before its snapshot finishes saving.
    const next = await (await post('/pair/v1/offers', {})).json()
    assert.equal((await post('/pair/v1/present', { ...payload, offerId: next.offerId, pin: next.pin })).status, 202)
    assert.equal((await post('/nodes/v1/pending/p/approve', { version: 1, member, expectedDeviceIdentityFingerprint: fp })).status, 200)
    const bob = devices.child(cluster.registry.getApprovedNodes()[0]!)!
    const issued = await devices.invite(bob, 'new')
    const sponsor = JSON.parse(Buffer.from(issued.invitation.slice('shadow-child:v1:'.length), 'base64').toString())
    const newMember = { kind: 'new', user: 'cara' }
    const otherKey = new Uint8Array(32).fill(6), otherFp = await devicePublicKeyFingerprint(otherKey)
    assert.equal((await post('/pair/v1/present', { ...payload, offerId: sponsor.offerId, pin: sponsor.pin, member: newMember,
      pendingId: 'other', nodeId: 'other-node', credentialId: 'other-credential', deviceId: 'other-device',
      devicePublicKey: encodeBase64Url(otherKey), deviceIdentityFingerprint: otherFp })).status, 202)
    adapter.save = async snapshot => {
      await save(snapshot)
      db.prepare('DELETE FROM child_members WHERE id=?').run(bob.id)
    }
    const partial = await post('/nodes/v1/pending/other/approve', { version: 1, member: newMember, expectedDeviceIdentityFingerprint: otherFp })
    assert.equal(partial.status, 409)
    assert.equal((await partial.json()).error, 'member_binding_incomplete')
    assert.equal(cluster.registry.getNodeState('other-node'), 'approved')
    assert.equal(db.prepare("SELECT 1 FROM users WHERE user='cara'").get(), undefined)
    assert.deepEqual(devices.list(), {})
  } finally { await cluster.closeNodeConnections(); db.close() }
}))
