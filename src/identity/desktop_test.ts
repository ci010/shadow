import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { startMainRuntime } from '../runtime/main/start.ts'
import { ConfigSchema } from '../config/schema.ts'
import { devicePublicKeyFingerprint, encodeBase64Url } from '../cluster/device-challenge.ts'
import { DeviceCredentialProof } from '../cluster/device-credentials.ts'
import { requestDeviceChallengeProtocol } from '../cluster/device-challenge-client.ts'
import { DEVICE_UI_SESSION, DEVICE_UI_SESSION_CHALLENGE } from '../cluster/direct-device-ui.ts'
import { decodeChildInvitation } from '../../app/src/device-pairing-invitation.ts'

async function portNumber() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as import('node:net').AddressInfo).port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

test('Main and team Child can invite new members; personal Child grants share attribution, not administration', { timeout: 65000 }, async t => {
  await withTempWorkspace(async root => {
    const env = { ...process.env, GITHUB_COPILOT_TOKEN_DIR: join(root, 'empty-auth') } as NodeJS.ProcessEnv
    for (const key of Object.keys(env)) if (/^SHADOW_(IDENTITY|MOBILE)_/.test(key)) delete env[key]
    const mobilePort = await portNumber()
    env.SHADOW_MOBILE_ORIGIN = 'https://mobile.example.test'
    env.SHADOW_MOBILE_PORT = String(mobilePort)
    t.mock.property(process, 'env', env)
    const home = join(root, 'main')
    await mkdir(home)
    const config = ConfigSchema.parse({ agent: { workspace: home, model: 'fixture@openai' }, channels: {}, mcp: {},
      providers: { openai: { apiKey: 'synthetic-unused', baseUrl: 'http://127.0.0.1:1/v1' } } })
    const port = await portNumber(), gateway = { port, host: '127.0.0.1', launchCredential: crypto.randomUUID() }
    const base = `http://127.0.0.1:${port}`, main = `Bearer ${gateway.launchCredential}`
    const start = () => startMainRuntime(config, { gateway })
    let runtime = await start()
    async function send(auth: string, path: string, body?: object, expected = 200, method = body ? 'POST' : 'GET') {
      const res = await fetch(base + path, { method, headers: { ...(auth && { Authorization: auth }), 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) })
      assert.equal(res.status, expected, `${method} ${path}: ${res.status}`)
      return res.json()
    }
    const admin = '/nodes/v1/pending', account = '/api/team/account/', project = '/projects/default/api'
    async function present(id: string, offer: {offerId: string; pin: string}, kind: 'new' | 'existing', user = 'bob', invitedBy?: string) {
      const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign','verify'])
      const key = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))
      const fp = await devicePublicKeyFingerprint(key)
      const auth = { deviceId: `device-${id}`, nodeId: `node-${id}`, credentialId: `credential-${id}` }
      const pendingId = `pending-${id}`, member = { kind, user }
      await send('', '/pair/v1/present', { version: 1, pin: offer.pin, offerId: offer.offerId, pendingId, ...auth,
        deviceIdentityFingerprint: fp, devicePublicKey: encodeBase64Url(key), displayName: `Computer ${id}`, member }, 202)
      const pending = await send(main, admin)
      assert.equal(pending.team, true)
      const entry = pending.pending.find((p:{ pendingId: string }) => p.pendingId === pendingId)
      assert.deepEqual(entry.member, member)
      assert.equal(entry.invitedBy, invitedBy)
      assert.equal('memberSource' in entry, false)
      return {
        approve: (expected = 200) => send(main, `${admin}/${pendingId}/approve`, { version: 1, expectedDeviceIdentityFingerprint: fp, member }, expected),
        reject: () => send(main, `${admin}/${pendingId}/reject`, { expectedDeviceIdentityFingerprint: fp }),
        async rejoin(next: { offerId: string; pin: string }) {
          const member = { kind: 'existing', user: 'bob' }
          await send('', '/pair/v1/present', { version: 1, pin: next.pin, offerId: next.offerId, pendingId, ...auth,
            deviceIdentityFingerprint: fp, devicePublicKey: encodeBase64Url(key), displayName: `Computer ${id}`, member }, 202)
          await send(main, `${admin}/${pendingId}/approve`, { version: 1, expectedDeviceIdentityFingerprint: fp, member })
        },
        async login() {
          const proof = await requestDeviceChallengeProtocol(base, auth,
            new DeviceCredentialProof(async bytes => new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, new Uint8Array(bytes)))),
            fetch, AbortSignal.timeout(5000), DEVICE_UI_SESSION_CHALLENGE)
          const res = await fetch(base + DEVICE_UI_SESSION, { method: 'POST', headers: { 'X-Shadow-Device-Proof': proof } })
          assert.equal(res.status, 200)
          return `ShadowDevice ${(await res.json()).token}`
        },
      }
    }
    try {
      const owner = await send(main, '/api/team')
      assert.equal(owner.user, 'admin')
      assert.deepEqual(owner.profile, { displayName: 'admin', completed: false })
      assert.deepEqual((await send(main, account + 'profile', { displayName: '主机用户' })).profile, { displayName: '主机用户', completed: true })
      await send(main, '/nodes/v1/network', { version: 1, enabled: true, host: gateway.host, port, allowInsecureLocalTransport: true }, 200, 'PUT')
      const offer = await send(main, '/pair/v1/offers', {}, 201)
      assert.deepEqual(offer.member, { kind: 'new' })
      const laptop = await present('laptop', offer, 'new')
      assert.deepEqual((await send(main, admin)).members, {})
      await laptop.approve()
      const primary = await laptop.login()
      assert.equal((await send(primary, '/api/team')).user, 'bob')
      await send(primary, '/pair/v1/offers', {}, 401)
      await send(primary, admin, undefined, 401)
      await send(primary, account + 'subscribe', { id: 'default', subscribed: true })
      const invitation = decodeChildInvitation((await send(primary, account + 'childOffer', {})).invitation)
      assert.deepEqual(invitation.member, {kind:'existing', user:'bob'})
      assert.equal(invitation.endpoint, base)
      const work = await present('work', invitation, 'existing')
      await work.approve()
      const second = await work.login()
      const info = await send(second, '/api/team')
      assert.equal(info.desktop, 'child')
      assert.equal(info.user, 'bob')
      assert.equal(info.projects[0].subscribed, true)
      const session = await send(second, project + '/sessions', {topic: 'from second device'})
      const state = await send(primary, project + '/team/state')
      assert.equal(state.owners[session.sessionId], 'bob')
      assert.equal((await send(main, project + '/team/state')).user, 'admin')
      assert.equal((await send(primary, '/api/team')).displayNames.admin, '主机用户')
      await send(primary, account + 'admit', { user: 'admin' }, 403)
      const duplicate = await present('duplicate', await send(main, '/pair/v1/offers', {}, 201), 'new')
      await duplicate.approve(400)
      await duplicate.reject()
      const memberOffer = account + 'memberOffer'
      async function invite(auth: string) {
        const response = await send(auth, memberOffer, {})
        const decoded = decodeChildInvitation(response.invitation)
        assert.equal(decoded.expiresAt, response.expiresAt)
        assert.deepEqual(decoded.member, { kind: 'new' })
        assert.equal(decoded.endpoint, base)
        return decoded
      }
      await send(primary, '/nodes/v1/mobile/settings', undefined, 401)
      await send(primary, '/nodes/v1/mobile/pairing', {}, 401)
      const mobile = `http://127.0.0.1:${mobilePort}`
      const { code } = await send(main, '/nodes/v1/mobile/pairing', {})
      const headers = { Origin: 'capacitor://localhost', 'Content-Type': 'application/json' }
      const paired = await fetch(mobile + '/mobile/v1/pair', { method: 'POST', headers, body: JSON.stringify({ code }) })
      assert.equal(paired.status, 200)
      const phone = { ...headers, Authorization: `Bearer ${(await paired.json()).accessToken}` }
      assert.equal((await fetch(mobile + '/api/projects', { headers: phone })).status, 200)
      assert.equal((await fetch(mobile + memberOffer, { method: 'POST', headers: phone, body: '{}' })).status, 401)
      await send(main, memberOffer, {}, 403)
      await send(primary, memberOffer, { invitedBy: 'alice' }, 403)
      await send(primary, '/nodes/v1/node-work/revoke', {}, 401)
      await send(primary, '/nodes/v1/network', { version: 1, enabled: false }, 401, 'PUT')
      const recruit = await present('recruit', await invite(primary), 'new', 'cara', 'bob')
      for (const action of ['approve', 'reject']) await send(primary, `${admin}/pending-recruit/${action}`, {}, 401)
      const refused = await present('refused', await invite(second), 'new', 'dan', 'bob')
      await refused.reject()
      await refused.approve(404)
      const stale = await present('stale', await invite(second), 'new', 'dan', 'bob')
      // Both kinds share the same per-user budget across devices.
      await invite(primary)
      await send(second, memberOffer, {}, 403)
      await runtime.shutdown()
      runtime = await start()
      const waiting = await send(main, admin)
      assert.equal(waiting.pending.length, 2)
      assert.ok(waiting.pending.every((p: { invitedBy: string }) => p.invitedBy === 'bob'))
      assert.equal(waiting.members['node-recruit'], undefined)
      await recruit.approve()
      const joined = await recruit.login()
      assert.equal((await send(joined, '/api/team')).user, 'cara')
      await send(joined, admin, undefined, 401)
      await send(main, '/nodes/v1/node-recruit/revoke', {})
      const again = await laptop.login(), other = await work.login()
      const devices = (await send(again, account + 'status', {})).devices
      assert.equal(devices.length, 2)
      const id = devices.find((x:{current:boolean}) => !x.current).id
      const rejoin = decodeChildInvitation((await send(again, account + 'childOffer', {})).invitation)
      await send(main, '/nodes/v1/node-work/revoke', {})
      await work.rejoin(rejoin)
      const renewed = await work.login()
      const rebound = (await send(renewed, account + 'status', {})).devices.find((x:{current:boolean}) => x.current).id
      assert.notEqual(rebound, id)
      await stale.approve(400) // Same node and user, but no longer the same binding.
      await stale.reject()
      const withdrawn = await present('withdrawn', await invite(renewed), 'new', 'dan', 'bob')
      const third = await present('third', decodeChildInvitation((await send(renewed, account + 'childOffer', {})).invitation), 'existing')
      await send(main, account + 'revoke', { id: rebound }, 403)
      await send(again, account + 'revoke', { id: rebound })
      await send(renewed, '/api/team', undefined, 401)
      await send(renewed, memberOffer, {}, 401)
      await withdrawn.approve(400)
      await third.approve(400)
      await send(other, '/api/team', undefined, 401)
      assert.deepEqual((await send(main, admin)).members, { 'node-laptop': 'bob' })
      await send(main, '/nodes/v1/node-work/revoke', {}) // node still exists independently
      await send(main, '/nodes/v1/node-laptop/revoke', {})
      await send(again, '/api/team', undefined, 401)
    } finally { await runtime.shutdown() }
  })
})
