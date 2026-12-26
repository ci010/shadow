import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ProtectedEd25519DeviceCredentialProvider, type ProtectedDeviceKeyStore } from '../cluster/device-credentials.ts'
import { folderFixture } from '../folders/test-fixtures.ts'
import { loadEndpointKey } from '../network/iroh/endpoint.ts'
import { effectiveChildConfig, type ChildCutover } from './child-cutover.ts'
import { runChildPairingCli } from './child-pairing-cli.ts'
import { runUpgrade } from './child-upgrade-cli.ts'
import { startProductionChildRuntime } from './production-child.ts'
import { deriveRuntimePaths } from './runtime-cli.ts'

async function fixture(t: TestContext) {
  const { workspace: dataDir, folders, root } = await folderFixture(t)
  const path = join(root, 'child.json')
  const config = { version: 1 as const, mode: 'child' as const, dataDir, mainEndpoint: 'http://127.0.0.1:43125',
    allowInsecureLocalTransport: true, localNodeId: 'child-1', workdirs: [{ workdirId: 'folder-root', rootPath: folders, displayName: 'Work' }] }
  const original = JSON.stringify(config, null, 2) + '\n'
  await writeFile(path, original)
  const paths = deriveRuntimePaths(path, dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  const keys = new Map<string, Uint8Array>()
  const keyStore: ProtectedDeviceKeyStore = { providerId: 'fixture', load: async id => keys.get(id) ?? null,
    save: async (id, bytes) => { keys.set(id, bytes) } }
  const identity = await new ProtectedEd25519DeviceCredentialProvider(keyStore).loadOrCreateKey('key', AbortSignal.timeout(5000))
  const auth = { deviceId: 'device', credentialId: 'credential', nodeId: config.localNodeId, deviceIdentityFingerprint: identity.deviceIdentityFingerprint }
  const ref = { version: 1, kind: 'protected-device-credential', ...auth, keyId: identity.keyId, providerId: identity.providerId } as const
  await mkdir(join(dataDir, 'credentials'))
  await writeFile(paths.childCredentialPath, JSON.stringify(ref))
  const marker = join(dataDir, 'iroh-cutover.v1.json')
  const binding = join(dataDir, 'iroh-target.v1.json')
  const target = { kind: 'iroh', endpointId: 'ab'.repeat(32), addresses: ['127.0.0.1:12345'] }
  const c: ChildCutover = { version: 1, role: 'child', ...auth, mainEndpoint: `iroh://${target.endpointId}`,
    legacyEndpoint: config.mainEndpoint, peerId: 'cd'.repeat(32) }
  const save = async () => {
    await writeFile(marker, JSON.stringify(c))
    await writeFile(binding, JSON.stringify({ version: 1, nodeId: auth.nodeId, peerId: c.peerId, target }))
  }
  await save()
  return { config, paths, path, original, keyStore, keys, marker, binding, target, ref, c, save }
}

test('Child cutover rejects incomplete or foreign state before dialing or provisioning; no marker keeps legacy config', async t => {
  const f = await fixture(t)
  const read = () => effectiveChildConfig(f.config, f.paths.dataDir, f.ref)
  assert.deepEqual(await read(), { ...f.config, mainEndpoint: f.c.mainEndpoint, allowInsecureLocalTransport: false })
  for (const delta of [{ role: 'main' }, { version: 2 }, { deviceId: 'other' }, { credentialId: 'other' }, { nodeId: 'other' },
    { deviceIdentityFingerprint: 'other' }, { legacyEndpoint: 'https://other.test' }, { peerId: '11'.repeat(32) },
    { mainEndpoint: `iroh://${'22'.repeat(32)}` }, { extra: true }]) {
    await writeFile(f.marker, JSON.stringify({ ...f.c, ...delta }))
    await assert.rejects(read, /cutover/)
  }
  await writeFile(f.marker, '{')
  await assert.rejects(read, SyntaxError)
  await f.save()
  await rm(f.binding)
  await assert.rejects(startProductionChildRuntime(f.config, f.paths, { keyStore: f.keyStore }), /ENOENT/)
  await f.save()
  await rm(f.paths.childCredentialPath)
  await assert.rejects(startProductionChildRuntime(f.config, f.paths, { keyStore: f.keyStore }), /credential reference is missing/)
  const input = async function* () { yield JSON.stringify({ displayName: 'test', pin: '123456', offerId: 'test' }) }
  await assert.rejects(runChildPairingCli(['--config', f.path], input(), assert.fail, { keyStore: f.keyStore }), /cutover/)
  assert.equal(f.keys.size, 1)
  await rm(f.marker)
  assert.equal(await read(), f.config)
})

test('Child cutover keeps legacy scope and refuses missing protected Iroh key, upgrade and identity rewrite', async t => {
  const f = await fixture(t)
  const runtime = await startProductionChildRuntime(f.config, f.paths, { keyStore: f.keyStore })
  t.after(() => runtime.shutdown())
  await assert.rejects(runtime.ready, /Missing paired iroh endpoint key/)
  const scope = createHash('sha256').update(JSON.stringify([new URL(f.c.legacyEndpoint).href, f.ref.credentialId])).digest('hex')
  assert.deepEqual(await readdir(join(f.paths.dataDir, 'managed-session-workdirs-v1')), [scope])
  const args = ['--config', f.path]
  for (const options of [['--main-id', f.target.endpointId], ['--restore']]) {
    await assert.rejects(runUpgrade([...args, ...options], f.keyStore), /cutover/)
  }
  await assert.rejects(runChildPairingCli([...args, '--restore-identity'], undefined, assert.fail, { keyStore: f.keyStore }), /cutover/)
  assert.equal(await readFile(f.path, 'utf8'), f.original)
})

test('Child cutover accepts only pinned Main v2 recovery, saving authenticated hints without rewriting legacy files', async t => {
  const f = await fixture(t)
  const { SecretKey } = await import('@number0/iroh')
  const bytes = await loadEndpointKey(f.keyStore, `child:${f.c.nodeId}`, true, AbortSignal.timeout(5000))
  f.c.peerId = SecretKey.fromBytes(bytes).public().toString()
  await f.save()
  const next = { ...f.target, addresses: ['127.0.0.1:23456'] }
  const run = (endpointId: string) => {
    const data = { offerId: 'offer', pin: '123456' }
    const offer = { version: 2, ...data, transport: { ...f.target, endpointId }, expiresAt: new Date(Date.now() + 60000).toISOString() }
    const irohInvitation = `shadow-child:v2:${Buffer.from(JSON.stringify(offer)).toString('base64url')}`
    const input = async function* () { yield JSON.stringify({ ...data, displayName: 'Child', irohInvitation }) }
    return runChildPairingCli(['--config', f.path, '--re-pair'], input(), text => assert.equal(JSON.parse(text).state, 'route-restored'), { keyStore: f.keyStore })
  }
  t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:\d+\//)
    if (init.body) return Response.json({ ...JSON.parse(String(init.body)), challengeId: 'challenge-1', audience: 'ws://main.test/cluster/v1/node',
      nonce: 'bm9uY2U', expiresAt: new Date(Date.now() + 60000).toISOString() })
    if (init.method === 'POST') return Response.json({ version: 1, token: 'a'.repeat(43), expiresAt: Date.now() + 60000 })
    assert.equal(new URL(url).pathname, '/nodes/v1/iroh/target')
    return Response.json(next)
  })
  await assert.rejects(run('11'.repeat(32)), /invitation does not match/)
  const peer = f.c.peerId
  f.c.peerId = '11'.repeat(32)
  await f.save()
  await assert.rejects(run(f.target.endpointId), /Protected Iroh key does not match/)
  f.c.peerId = peer
  await f.save()
  const stored = f.keys.get(f.ref.keyId)!
  f.keys.delete(f.ref.keyId)
  await assert.rejects(run(f.target.endpointId), /Protected device credential was not found/)
  assert.equal(f.keys.has(f.ref.keyId), false)
  f.keys.set(f.ref.keyId, stored)
  await run(f.target.endpointId)
  assert.deepEqual(JSON.parse(await readFile(f.binding, 'utf8')).target, next)
  assert.equal(await readFile(f.path, 'utf8'), f.original)
  assert.equal(await readFile(f.paths.childCredentialPath, 'utf8'), JSON.stringify(f.ref))
  assert.equal(await readFile(f.marker, 'utf8'), JSON.stringify(f.c))
})
