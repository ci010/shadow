import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { test } from 'node:test'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { Passkeys, type Key } from './passkey.ts'
import { TOTP } from 'otpauth'
import { Accounts } from './accounts.ts'
import { invite, openIdentityStore } from './store.ts'
import { withTempWorkspace } from '../testing/workspace.ts'

const origin = 'https://shadow.example:8443'
const rpID = 'shadow.example'
const user = 'alice'
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest()

// Synthetic ES256 authenticator with none attestation. Exercise the real library on both paths.
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  const cose = isoCBOR.encode(new Map<number, number | Buffer>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')],
  ]))
  const raw = randomBytes(32)
  const id = raw.toString('base64url')
  const envelope = { id, rawId: id, type: 'public-key', clientExtensionResults: {} }
  return {
    create(challenge: string, uv = true) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', origin, challenge })).toString('base64url')
      const authData = Buffer.concat([
        hash(rpID), Buffer.from([uv ? 0x45 : 0x41]), Buffer.alloc(4 + 16), Buffer.from([0, raw.length]), raw, cose,
      ])
      const attestation = isoCBOR.encode(new Map<string, string | Buffer | Map<never, never>>([
        ['fmt', 'none'], ['authData', authData], ['attStmt', new Map<never, never>()],
      ]))
      return { ...envelope, response: { clientDataJSON, attestationObject: Buffer.from(attestation).toString('base64url') } }
    },
    get(challenge: string, userHandle: string, uv = true, clientOrigin = origin) {
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: clientOrigin, challenge }))
      const data = Buffer.concat([hash(rpID), Buffer.from([uv ? 5 : 1, 0, 0, 0, 1])])
      const signature = sign('sha256', Buffer.concat([data, hash(client)]), privateKey)
      return { ...envelope, response: {
        userHandle, clientDataJSON: client.toString('base64url'), authenticatorData: data.toString('base64url'),
        signature: signature.toString('base64url'),
      } }
    },
  }
}

test('only HTTPS DNS origins enable passkeys', async () => {
  for (const input of ['', 'http://shadow.example', 'https://127.1', 'https://[::1]', 'https://bad_name', `${origin}/path`]) {
    const adapter = new Passkeys(input)
    assert.equal(adapter.enabled, false)
    await assert.rejects(adapter.registerOptions(user, []))
  }
  assert.equal(new Passkeys(origin).enabled, true)
})

test('register and authenticate with UV, persisted JSON, allowed IDs and increasing counter', async () => {
  const adapter = new Passkeys(origin)
  const device = authenticator()
  await assert.rejects(adapter.loginOptions(user, []))
  const options = await adapter.registerOptions(user, [])
  assert.equal(options.rp.id, rpID)
  assert.equal(options.authenticatorSelection?.userVerification, 'required')
  const registration = device.create(options.challenge)
  const key: Key = JSON.parse(JSON.stringify(await adapter.register(user, registration)))
  await assert.rejects(adapter.register(user, registration), /challenge/)
  const next = await adapter.registerOptions(user, [key])
  assert.equal(next.user.id, options.user.id)
  assert.equal(next.excludeCredentials?.[0].id, key.id)
  await assert.rejects(adapter.register(user, device.create(next.challenge)), /duplicate/)
  const login = await adapter.loginOptions(user, [key])
  assert.equal(login.userVerification, 'required')
  assert.equal(login.allowCredentials?.[0].id, key.id)
  const assertion = device.get(login.challenge, key.userHandle)
  const success = adapter.login(user, assertion, [key])
  await assert.rejects(adapter.login(user, assertion, [key]), /challenge/)
  const updated = await success
  assert.deepEqual(updated, { ...key, counter: 1 })
  assert.equal(key.counter, 0)
  const repeat = await adapter.loginOptions(user, [updated])
  await assert.rejects(adapter.login(user, device.get(repeat.challenge, key.userHandle), [updated]), /counter/i)
})

test('reject unverified user, wrong origin, mismatched handle and revoked credential', async () => {
  const adapter = new Passkeys(origin)
  const device = authenticator()
  const first = await adapter.registerOptions(user, [])
  await assert.rejects(adapter.register(user, device.create(first.challenge, false)))
  await assert.rejects(adapter.register(user, device.create(first.challenge)), /challenge/)
  const second = await adapter.registerOptions(user, [])
  const key = await adapter.register(user, device.create(second.challenge))
  const challenge = async () => (await adapter.loginOptions(user, [key])).challenge
  await assert.rejects(adapter.login(user, device.get(await challenge(), key.userHandle, false), [key]))
  await assert.rejects(adapter.login(user, device.get(await challenge(), key.userHandle, true, 'https://shadow.example'), [key]))
  await assert.rejects(adapter.login(user, device.get(await challenge(), 'another'), [key]))
  await assert.rejects(adapter.login(user, device.get(await challenge(), key.userHandle), []))
  const wrongDevice = authenticator().get(await challenge(), key.userHandle)
  await assert.rejects(adapter.login(user, { ...wrongDevice, id: key.id, rawId: key.id }, [key]), /authentication failed/)
})

test('challenges are scoped by user and operation, expire and evict oldest', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const adapter = new Passkeys(origin)
  const device = authenticator()
  const issue = async () => device.create((await adapter.registerOptions(user, [])).challenge)
  await assert.rejects(adapter.register('bob', await issue()), /challenge/)
  await assert.rejects(adapter.login(user, await issue(), []), /challenge/)
  const expired = await issue()
  t.mock.timers.tick(120_000)
  await assert.rejects(adapter.register(user, expired), /challenge/)
  const oldest = await issue()
  for (let i = 0; i < 1024; i++) await adapter.registerOptions(user, [])
  await assert.rejects(adapter.register(user, oldest), /challenge/)
})

test('passkey requires a binding; reset revokes other devices; recovery rotates', () => withTempWorkspace(async home => {
  const db = openIdentityStore(home)
  try {
    let now = Date.now()
    const accounts = new Accounts(db, randomBytes(32), origin, () => [], () => now)
    const call = (action: string, data = {}, cookie = '') => accounts.handle(action, data, cookie)
    const jar = (cookies: string[]) => cookies.map(c => c.split(';')[0]).join('; ')
    const ticket = invite(db, user)
    const { secret } = (await call('setup', { ticket })).body as {secret:string}
    const next = () => new TOTP({ secret }).generate({ timestamp: now += 60_000 })
    const enrolled = await call('enroll', { ticket, code: next(), label: 'primary' })
    const primary = jar(enrolled.cookies!)
    const old = (enrolled.body as {recovery:string}).recovery
    const { recovery } = (await call('rotateRecovery', { code: next() }, primary)).body as {recovery:string}
    await assert.rejects(call('bind', { user, recovery: old, code: next(), label: 'other' }))
    const other = jar((await call('bind', { user, recovery, code: next(), label: 'other' })).cookies!)
    const options = (await call('registerOptions', { code: next() }, primary)).body as {challenge:string;user:{id:string}}
    const auth = authenticator()
    await call('register', { response: auth.create(options.challenge) }, primary)
    await call('logout', {}, primary)
    await assert.rejects(call('resume', {}, primary))
    await assert.rejects(call('loginOptions'))
    const { challenge } = (await call('loginOptions', {}, primary)).body as {challenge:string}
    const assertion = { response: auth.get(challenge, options.user.id) }
    await assert.rejects(call('login', assertion))
    const session = await call('login', assertion, primary)
    const restored = jar([primary.split(';')[0], ...session.cookies!])
    await call('resetPasskeys', { code: next() }, restored)
    await assert.rejects(call('resume', {}, other))
    assert.ok((await call('resume', {}, restored)).cookies)
  } finally { db.close() }
}))
