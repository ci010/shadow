import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createBackendPairingCommand, FileChildBootstrap, parseChildPairInput, type ChildPairInput } from './child.js'
import { AtomicLaunchProfileStore } from './launch-profile.js'
import { AtomicFileBootstrapStateStorage } from './storage.js'
import { BootstrapCoordinator } from './coordinator.js'
import { handlePairChild } from '../ipc-main-handlers.js'

const root = resolve('.test-child-bootstrap')
function input(path = root): ChildPairInput {
  return { endpoint: 'http://192.168.1.10:43125', offerId: 'offer-1', pin: '123456',
    displayName: 'Child laptop', dataDir: join(path, 'home'), workdir: join(path, 'work'),
    allowInsecureLocalTransport: true, executionConsent: true }
}
test('Child IPC validates consent, transport, PIN, fields and filesystem scope before calling coordinator', async () => {
  let calls = 0
  const coordinator = { pairChild: async () => { calls++; return { ok: true as const, state: { version: 1 as const, revision: 1, mode: 'child' as const, step: 'complete' as const } } } }
  for (const value of [null, { ...input(), pin: 'bad' }, { ...input(), allowInsecureLocalTransport: false },
    { ...input(), executionConsent: false }, { ...input(), unknown: true }, { ...input(), dataDir: 'relative' },
    { ...input(), workdir: join(root, 'home', 'private') }, { ...input(), endpoint: 'https://user:secret@main.test' }]) {
    assert.throws(() => handlePairChild(coordinator, [value]))
  }
  assert.throws(() => handlePairChild(coordinator, [input(), 'extra']))
  assert.equal(calls, 0)
  await handlePairChild(coordinator, [input()])
  assert.equal(calls, 1)
  assert.equal(parseChildPairInput({ ...input(), endpoint: 'https://main.test', allowInsecureLocalTransport: false }).endpoint, 'https://main.test')
})

const irohEndpoint = `iroh://${'ab'.repeat(32)}`
const irohInvitation = `shadow-child:v2:${Buffer.from('{"fixture":true}').toString('base64url')}`
function irohInput(path = root): ChildPairInput {
  return { ...input(path), endpoint: irohEndpoint, allowInsecureLocalTransport: false, irohInvitation }
}

test('Iroh IPC requires a canonical peer, secure transport and bounded v2 invitation only for Iroh', () => {
  const valid = irohInput()
  assert.deepEqual(parseChildPairInput(valid), valid)
  const max = irohInvitation.padEnd(4096, 'A')
  assert.equal(parseChildPairInput({ ...valid, irohInvitation: max }).irohInvitation, max)
  for (const value of [
    { ...input(), irohInvitation }, { ...valid, allowInsecureLocalTransport: true },
    { ...input(), endpoint: irohEndpoint, allowInsecureLocalTransport: false },
    ...[undefined, '', 'shadow-child:v1:e30', 'shadow-child:v2:', `${irohInvitation}=`, max + 'A']
      .map(irohInvitation => ({ ...valid, irohInvitation })),
    ...[irohEndpoint + '/', irohEndpoint.toUpperCase(), irohEndpoint.slice(0, -1), irohEndpoint + '?a']
      .map(endpoint => ({ ...valid, endpoint })),
  ]) assert.throws(() => parseChildPairInput(value), TypeError)
})

test('Iroh retry preserves v1 identity, not invitation, and startup uses only the bridge API', async t => {
  const directory = join(root, randomUUID())
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.json')
  const raw = irohInput(directory)
  const failed = new FileChildBootstrap(configPath, async () => { throw new Error('offline') })
  await assert.rejects(failed.pair(raw), /offline/)
  const first = await failed.readConfig()
  assert.equal(first.version, 1)
  assert.equal(first.mainEndpoint, irohEndpoint)
  assert.equal(first.allowInsecureLocalTransport, false)
  const child = new FileChildBootstrap(configPath, async payload => {
    assert.deepEqual(payload, { offerId: raw.offerId, pin: raw.pin, displayName: raw.displayName, irohInvitation })
  })
  assert.equal((await child.info()).endpoint, irohEndpoint)
  assert.equal('irohInvitation' in await child.info(), false)
  // A lost pending receipt must not let the wizard overwrite the only way back.
  await writeFile(join(raw.dataDir, 'iroh-target.v1.json'), '{}')
  assert.equal((await child.info()).endpointPinned, true)
  await assert.rejects(child.pair(input(directory)), /original Iroh Main/)
  await assert.rejects(child.pair({ ...raw, endpoint: `iroh://${'cd'.repeat(32)}` }), /original Iroh Main/)
  assert.deepEqual(await child.readConfig(), first)
  let apiBase = 'http://127.0.0.1:47952'
  const coordinator = new BootstrapCoordinator(new AtomicFileBootstrapStateStorage(join(directory, 'wizard.json')),
    { writeMain: async () => {} }, { initialize: async () => {} },
    { start: async options => {
      assert.deepEqual(options, { role: 'child', port: 0, requireIrohBridge: true })
      return { phase: 'ready', role: 'child', apiBase }
    } }, new AtomicLaunchProfileStore(join(directory, 'launch.json')),
    { readMain: async () => { throw new Error('unexpected Main') } }, undefined, child)
  await coordinator.dispatch({ type: 'select-role', mode: 'child' })
  assert.equal((await handlePairChild(coordinator, [raw])).ok, true)
  assert.deepEqual(await child.readConfig(), first)
  const result = await coordinator.ensureRuntime()
  assert.ok(result.ok)
  assert.equal(result.context.apiBase, apiBase)
  assert.equal(result.context.localNodeId, first.localNodeId)
  assert.ok(result.context.mode === 'child')
  assert.match(result.context.mainStorageScope!, /^iroh:[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(result.context).includes(irohEndpoint.slice(7)))
  apiBase = 'http://127.0.0.1:47953'
  const restarted = await coordinator.ensureRuntime()
  assert.ok(restarted.ok && restarted.context.mode === 'child')
  assert.equal(restarted.context.apiBase, apiBase)
  assert.equal(restarted.context.mainStorageScope, result.context.mainStorageScope)
  for (const name of ['config.json', 'wizard.json', 'launch.json']) {
    const text = await readFile(join(directory, name), 'utf8')
    for (const secret of [irohInvitation, raw.pin, raw.offerId, result.context.apiBase, apiBase]) assert.ok(!text.includes(secret))
  }
})

test('failed pairing retains identity without PIN and allows endpoint correction but not a new home', async t => {
  const directory = join(root, randomUUID())
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'bootstrap.json')
  let attempts = 0
  const bootstrap = new FileChildBootstrap(configPath, async () => { if (++attempts === 1) throw new Error('offline') })
  await assert.rejects(bootstrap.pair(input(directory)), /offline/)
  const first = await bootstrap.readConfig()
  assert.equal((await bootstrap.info()).saved, true)
  const restarted = new FileChildBootstrap(configPath, async () => { attempts++ })
  await restarted.pair(input(directory))
  assert.equal((await restarted.readConfig()).localNodeId, first.localNodeId)
  assert.equal(attempts, 2)
  const text = await readFile(configPath, 'utf8')
  assert.ok(!text.includes('123456') && !text.includes('offer-1') && !text.includes('executionConsent'))
  await assert.rejects(restarted.pair({ ...input(directory), dataDir: join(directory, 'new-home') }), /existing device identity/)
  await writeFile(configPath, JSON.stringify({ ...first, allowDeviceHome: true }))
  assert.equal((await restarted.readConfig()).allowDeviceHome, true)
  await restarted.pair({ ...input(directory), endpoint: 'https://corrected.test' })
  assert.equal((await restarted.readConfig()).localNodeId, first.localNodeId)
  assert.equal((await restarted.readConfig()).allowDeviceHome, true)
  const credentials = join(directory, 'home', 'credentials')
  await mkdir(credentials, { recursive: true })
  await writeFile(join(credentials, 'device-credential.v1.json'), JSON.stringify({ version: 1,
    nodeId: first.localNodeId, deviceIdentityFingerprint: 'sha256:test' }))
  await assert.rejects(restarted.pair(input(directory)), /already paired/)
  await assert.rejects(restarted.pair({ ...input(directory), endpoint: 'https://corrected.test', workdir: join(directory, 'other-work') }), /already paired/)
  assert.equal((await restarted.readConfig()).mainEndpoint, 'https://corrected.test')
})

test('pairing is privileged, persists Child role and resumes local runtime without claiming remote connection', async t => {
  const directory = join(root, randomUUID())
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true }))
  const storage = new AtomicFileBootstrapStateStorage(join(directory, 'wizard.json'))
  const profiles = new AtomicLaunchProfileStore(join(directory, 'launch.json'))
  const child = new FileChildBootstrap(join(directory, 'config.json'), async () => {})
  const launches: unknown[] = []
  const create = () => new BootstrapCoordinator(storage, { writeMain: async () => {} }, { initialize: async () => {} },
    { start: async options => { launches.push(options); return { phase: 'ready', role: 'child', apiBase: input(directory).endpoint } } },
    profiles, { readMain: async () => { throw new Error('must not read Main config') } }, undefined, child)
  const coordinator = create()
  await coordinator.dispatch({ type: 'select-role', mode: 'child' })
  for (const type of ['pairing-offer-entered', 'fingerprint-verified', 'device-named', 'child-capabilities-selected', 'sidecar-ready'] as const) {
    await assert.rejects(coordinator.dispatch({ type }), /dedicated bootstrap command/)
  }
  assert.equal((await coordinator.pairChild(input(directory))).ok, true)
  assert.equal((await storage.load())?.step, 'complete')
  const result = await create().ensureRuntime()
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.context.mode, 'child')
  assert.equal(result.context.mainConnection, 'connecting')
  assert.equal('uiScopes' in result.context, false)
  assert.deepEqual(launches, [{ role: 'child', port: 0 }])
  assert.deepEqual(await profiles.load(), { version: 1, role: 'child' })
  assert.equal(result.context.apiBase, input(directory).endpoint)
  await assert.rejects(coordinator.clear(), /identity is retained/)
  assert.equal((await coordinator.pairChild(input(directory))).ok, false)
})

test('Iroh recovery has a 60s subprocess budget while LAN retains 25s', async t => {
  const directory = join(root, randomUUID())
  const backend = join(directory, 'resources', 'backend', 'dist', 'src')
  await mkdir(backend, { recursive: true })
  await writeFile(join(backend, 'index.js'), 'process.stdin.resume(); setInterval(() => {}, 1000)')
  const command = createBackendPairingCommand({ executablePath: process.execPath, appPath: directory,
    resourcesPath: join(directory, 'resources'), userDataPath: join(directory, 'profile'), packaged: true })
  t.after(async () => {
    await command.stop()
    await rm(directory, { recursive: true, force: true })
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const payload = { offerId: 'retry', pin: '123456', displayName: 'Child' }
  const lan = assert.rejects(command(payload), /Pairing timed out/)
  let settled = false
  const iroh = assert.rejects(command({ ...payload, irohInvitation }, true).finally(() => { settled = true }), /Pairing timed out/)
  t.mock.timers.tick(25_000)
  await lan
  t.mock.timers.tick(34_999)
  await Promise.resolve()
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  await iroh
})

test('packaged pairing subprocess receives PIN only on stdin and can be stopped on desktop quit', async t => {
  const directory = join(root, randomUUID())
  const backend = join(directory, 'resources', 'backend', 'dist', 'src')
  await mkdir(backend, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(backend, 'index.js'), `
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (process.argv.includes(input.pin) || process.argv[2] !== 'child' || process.argv[3] !== 'pair'
      || process.argv[4] !== '--config') process.exit(2);
    if (input.offerId === 'iroh' && (input.irohInvitation !== '${irohInvitation}' || process.argv.length !== 6)) process.exit(2);
    if (process.argv[6] === '--re-pair') {
      process.stdout.write(JSON.stringify({version:1,state:'failed',code:'already-approved'}));
      process.exitCode = 1;
    } else if (input.offerId === 'wait') await new Promise(() => setInterval(() => {}, 1000));
    else process.stdout.write(JSON.stringify({version:1,state:'pending'}) + String.fromCharCode(10));
  `)
  const command = createBackendPairingCommand({ executablePath: process.execPath, appPath: directory,
    resourcesPath: join(directory, 'resources'), userDataPath: join(directory, 'profile'), packaged: true })
  await command({ offerId: 'offer-1', pin: '123456', displayName: 'Child' })
  await command({ offerId: 'iroh', pin: '123456', displayName: 'Child', irohInvitation })
  await assert.rejects(command({ offerId: 'fresh', pin: '123456', displayName: 'Child' }, true), /revoke it in Device management/)
  const pending = command({ offerId: 'wait', pin: '123456', displayName: 'Child' })
  const failed = assert.rejects(pending, /Pairing failed/)
  await new Promise(resolve => setTimeout(resolve, 50))
  await command.stop()
  await failed
  await assert.rejects(command({ offerId: 'offer-1', pin: '123456', displayName: 'Child' }), /shutting down/)
})


test('identity conflict loads saved settings but blocks pairing without writing or exposing credentials', async t => {
  const directory = join(root, randomUUID())
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.json')
  let calls = 0
  const bootstrap = new FileChildBootstrap(configPath, async () => { calls++ })
  await bootstrap.pair(input(directory))
  calls = 0
  const config = await bootstrap.readConfig()
  const original = await readFile(configPath, 'utf8')
  const credentials = join(config.dataDir, 'credentials')
  await mkdir(credentials, { recursive: true })
  const infoPath = join(credentials, 'device-pairing-info.v1.json')
  const credentialPath = join(credentials, 'device-credential.v1.json')
  const info = JSON.stringify({ version: 1, nodeId: 'other-node', fingerprint: 'sha256:other' })
  const credential = JSON.stringify({ version: 1, nodeId: 'other-node', deviceIdentityFingerprint: 'sha256:other', secret: 'never-export-this' })
  await writeFile(infoPath, info)
  await writeFile(credentialPath, credential)
  const result = await bootstrap.info()
  assert.equal(result.identityIssue, 'identity-conflict')
  assert.equal(result.saved, true)
  assert.equal(result.dataDir, config.dataDir)
  assert.equal(result.endpoint, config.mainEndpoint)
  assert.equal(result.fingerprint, undefined)
  assert.ok(!JSON.stringify(result).includes('never-export-this'))
  await assert.rejects(bootstrap.pair(input(directory)), /identity conflicts/)
  assert.equal(calls, 0)
  assert.equal(await readFile(configPath, 'utf8'), original)
  assert.equal(await readFile(infoPath, 'utf8'), info)
  assert.equal(await readFile(credentialPath, 'utf8'), credential)
  // The credential alone must also block mismatched identities.
  await rm(infoPath)
  assert.equal((await bootstrap.info()).identityIssue, 'identity-conflict')
  // An old home must not receive a randomly generated replacement config.
  const missingPath = join(directory, 'missing-config.json')
  const missing = new FileChildBootstrap(missingPath, async () => { calls++ }, config.dataDir, input(directory).workdir)
  assert.equal((await missing.info()).identityIssue, 'identity-conflict')
  await assert.rejects(missing.pair(input(directory)), /identity conflicts/)
  await assert.rejects(readFile(missingPath), { code: 'ENOENT' })
  assert.equal(calls, 0)
})

test('matching, missing and malformed identity metadata produce safe setup results', async t => {
  const directory = join(root, randomUUID())
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bootstrap = new FileChildBootstrap(join(directory, 'config.json'), async () => {})
  await bootstrap.pair(input(directory))
  const config = await bootstrap.readConfig()
  assert.equal((await bootstrap.info()).identityIssue, undefined)
  const credentials = join(config.dataDir, 'credentials')
  await mkdir(credentials, { recursive: true })
  const path = join(credentials, 'device-pairing-info.v1.json')
  await writeFile(path, JSON.stringify({ version: 1, nodeId: config.localNodeId, fingerprint: 'sha256:matching' }))
  assert.equal((await bootstrap.info()).fingerprint, 'sha256:matching')
  await writeFile(join(credentials, 'device-credential.v1.json'), JSON.stringify({ version: 1, nodeId: config.localNodeId, deviceIdentityFingerprint: 'sha256:different' }))
  assert.equal((await bootstrap.info()).identityIssue, 'identity-conflict')
  await writeFile(path, 'not-json-secret')
  const result = await bootstrap.info()
  assert.equal(result.identityIssue, 'identity-unreadable')
  assert.equal(result.fingerprint, undefined)
  await assert.rejects(bootstrap.pair(input(directory)), /identity conflicts/)
})


test('legacy Child workdir binding is read without rewrite and new pairing writes resource identity', async t => {
  const directory = join(root, randomUUID())
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.json')
  const bootstrap = new FileChildBootstrap(configPath, async () => {})
  await bootstrap.pair(input(directory))
  const current = await bootstrap.readConfig()
  assert.equal(current.workdirs[0].workdirId, 'desktop-workdir')
  assert.equal((await readFile(configPath, 'utf8')).includes('capabilityId'), false)
  const { workdirId, ...binding } = current.workdirs[0]
  for (const field of ['capabilityId', 'resourceId']) {
    const legacy = JSON.stringify({ ...current, workdirs: [{ ...binding, [field]: workdirId }] })
    await writeFile(configPath, legacy)
    assert.deepEqual(await bootstrap.readConfig(), current)
    assert.equal(await readFile(configPath, 'utf8'), legacy)
  }
  await writeFile(configPath, JSON.stringify({ ...current, workdirs: [{ ...binding, workdirId, capabilityId: workdirId }] }))
  await assert.rejects(bootstrap.readConfig(), /invalid/)
})

test('Child rejects unsupported pairing metadata before dispatch', () => {
  const directory = join(root, randomUUID())
  assert.throws(() => parseChildPairInput({ ...input(directory), member: { kind: 'new' } }))
})

test('only completed Child reopens pairing, preserving setup and requiring explicit re-pair across restarts', async t => {
  const directory = join(root, randomUUID())
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true }))
  const storage = new AtomicFileBootstrapStateStorage(join(directory, 'wizard.json'))
  const profiles = new AtomicLaunchProfileStore(join(directory, 'launch.json'))
  const configPath = join(directory, 'config.json')
  const commands: boolean[] = []
  const create = () => new BootstrapCoordinator(storage, { writeMain: async () => {} }, { initialize: async () => {} },
    { start: async () => { throw new Error('must not start while re-pairing') } }, profiles,
    { readMain: async () => { throw new Error('must not read Main config') } }, undefined,
    new FileChildBootstrap(configPath, async (_, rePair) => {
      commands.push(!!rePair)
      if (commands.length === 2) throw new Error('still approved')
    }))
  const coordinator = create()
  let stops = 0
  const stop = async () => { stops++ }
  await storage.save({ mode: 'main', version: 1, revision: 1, step: 'complete' })
  await assert.rejects(coordinator.reopenChildPairing(stop), /configured Child/)
  await storage.clear()
  await coordinator.dispatch({ type: 'select-role', mode: 'child' })
  await assert.rejects(coordinator.reopenChildPairing(stop), /configured Child/)
  assert.equal(stops, 0)
  await coordinator.pairChild(input(directory))
  const original = await readFile(configPath, 'utf8')
  await coordinator.reopenChildPairing(stop)
  assert.equal(stops, 1)
  await assert.rejects(coordinator.pairChild(input(directory)), /in progress/)
  const restarted = create()
  assert.deepEqual(await restarted.load(), { version: 1, mode: 'child', step: 're-pair-child', revision: 3 })
  assert.equal((await restarted.ensureRuntime()).ok, false)
  await assert.rejects(restarted.pairChild({ ...input(directory), workdir: join(directory, 'other') }), /Keep the saved/)
  await assert.rejects(restarted.pairChild(input(directory)), /still approved/)
  assert.equal((await storage.load())?.step, 're-pair-child')
  assert.equal((await create().pairChild(input(directory))).ok, true)
  assert.equal((await storage.load())?.step, 'complete')
  assert.deepEqual(commands, [false, true, true])
  assert.equal(await readFile(configPath, 'utf8'), original)
  assert.deepEqual(await profiles.load(), { version: 1, role: 'child' })
})

test('Child cutover keeps legacy bytes and folders, requires the bridge, never treats missing dependencies as first pairing', async t => {
  const directory = join(root, randomUUID())
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.json')
  const raw = input(directory)
  const child = new FileChildBootstrap(configPath, async () => {}, raw.dataDir, raw.workdir)
  await child.pair(raw)
  const original = await readFile(configPath, 'utf8')
  const config = await child.readConfig()
  const auth = { nodeId: config.localNodeId, deviceId: 'device', credentialId: 'cred', deviceIdentityFingerprint: 'fixture' }
  const ref = { version: 1, kind: 'protected-device-credential', providerId: 'fixture', keyId: 'key', ...auth }
  const peerId = 'cd'.repeat(32)
  const marker = join(raw.dataDir, 'iroh-cutover.v1.json')
  const binding = join(raw.dataDir, 'iroh-target.v1.json')
  const credential = join(raw.dataDir, 'credentials', 'device-credential.v1.json')
  const c = { version: 1, role: 'child', ...auth, legacyEndpoint: config.mainEndpoint, mainEndpoint: irohEndpoint, peerId }
  await writeFile(marker, JSON.stringify(c))
  await assert.rejects(child.info(), /cutover/)
  await mkdir(join(raw.dataDir, 'credentials'))
  await writeFile(credential, JSON.stringify(ref))
  await assert.rejects(child.info(), /cutover/)
  await assert.rejects(child.pair(raw), /cutover/)
  const target = { kind: 'iroh', addresses: ['127.0.0.1:12345'], endpointId: irohEndpoint.slice(7) }
  await writeFile(binding, JSON.stringify({ version: 1, nodeId: auth.nodeId, peerId, target }))
  await writeFile(marker, JSON.stringify({ ...c, credentialId: 'foreign' }))
  await assert.rejects(child.readConfig(), /cutover/)
  await writeFile(marker, JSON.stringify(c))
  assert.deepEqual(await child.readConfig(), { ...config, mainEndpoint: irohEndpoint, allowInsecureLocalTransport: false })
  for (const relayUrl of ['https://relay.example:8443', 'https://relay.example:9444', 'https://relay.iroh.network:9443',
    'https://user@relay.example:9443', 'https://relay.example:9443/path']) {
    await writeFile(binding, JSON.stringify({ version: 1, nodeId: auth.nodeId, peerId, target: { ...target, relayUrl } }))
    await assert.rejects(child.readConfig(), /cutover/)
  }
  for (const relayUrl of ['https://relay.example', 'https://relay.example:9443', 'https://[2001:db8::1]:9443']) {
    await writeFile(binding, JSON.stringify({ version: 1, nodeId: auth.nodeId, peerId, target: { ...target, relayUrl } }))
    assert.equal((await child.readConfig()).mainEndpoint, irohEndpoint)
  }
  const info = await child.info()
  assert.equal(info.endpointPinned, true)
  assert.equal(info.endpoint, irohEndpoint)
  assert.equal(info.allowInsecureLocalTransport, false)
  await assert.rejects(child.pair(raw), /cutover/)
  await child.pair(irohInput(directory), true)
  const coordinator = new BootstrapCoordinator(new AtomicFileBootstrapStateStorage(join(directory, 'wizard.json')),
    { writeMain: async () => {} }, { initialize: async () => {} },
    { start: async options => {
      assert.equal(options.requireIrohBridge, true)
      return { phase: 'ready', role: 'child', apiBase: 'http://127.0.0.1:47952' }
    } }, new AtomicLaunchProfileStore(join(directory, 'launch.json')),
    { readMain: async () => { throw new Error('unexpected Main') } }, undefined, child)
  await coordinator.dispatch({ type: 'select-role', mode: 'child' })
  assert.equal((await handlePairChild(coordinator, [irohInput(directory)])).ok, true)
  assert.equal((await coordinator.ensureRuntime()).ok, true)
  assert.equal(await readFile(configPath, 'utf8'), original)
  await rm(configPath)
  await assert.rejects(child.info(), /cutover/)
  await assert.rejects(child.pair(raw), /identity|cutover/)
})
