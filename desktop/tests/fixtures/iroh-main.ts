import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { ConfigSchema } from '../../../src/config/schema.ts'
import { pairProductionChild } from '../../../src/runtime/production-child-pairing.ts'
import { ProtectedEd25519DeviceCredentialProvider, resolveDeviceCredentialForConnect, type ProtectedDeviceKeyStore } from '../../../src/cluster/device-credentials.ts'
import { requestDeviceChallengeProtocol } from '../../../src/cluster/device-challenge-client.ts'
import { DEVICE_UI_SESSION, DEVICE_UI_SESSION_CHALLENGE } from '../../../src/cluster/direct-device-ui.ts'

const root = process.cwd()
assert.equal(process.env.HOME, root)
assert.match(root, /electron-device-[\da-f-]{36}$/)
const mode = process.argv[2]
assert.ok(mode === 'bridge' || mode === 'direct' || mode === 'integrated')
const host = '127.0.0.1'
const origin = (port: number) => `http://${host}:${port}`
async function availablePort() {
  const server = createServer().listen(0, host)
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

function memoryStore(): ProtectedDeviceKeyStore {
  const keys = new Map<string, Uint8Array>()
  return { providerId: 'test-memory', load: async key => keys.get(key)?.slice() ?? null,
    save: async (key, value) => { keys.set(key, value.slice()) } }
}

async function grant(endpoint: string, admin: (path: string, method: string, body?: unknown) => Promise<any>) {
  const { offerId, pin } = await admin('/pair/v1/offers', 'POST')
  const keyStore = memoryStore()
  const localNodeId = 'electron-child', dataDir = join(root, 'child')
  const signal = AbortSignal.timeout(15_000)
  const { pendingId, reference } = await pairProductionChild({ version: 1, mode: 'child', localNodeId, dataDir,
    mainEndpoint: endpoint, allowInsecureLocalTransport: true, workdirs: [] }, {
    bootstrapDirectory: dataDir, bootstrapConfigPath: join(dataDir, 'bootstrap.json'), dataDir,
    childCredentialPath: join(dataDir, 'credential.json'), mutableAgentConfigPath: join(dataDir, 'app.json'),
    clusterSnapshotPath: join(dataDir, 'registry.json'),
  }, { offerId, pin, displayName: 'Electron lab', keyStore, signal })
  await admin(`/nodes/v1/pending/${pendingId}/approve`, 'POST', {
    version: 1, expectedDeviceIdentityFingerprint: reference.deviceIdentityFingerprint,
  })
  const signer = await resolveDeviceCredentialForConnect(new ProtectedEd25519DeviceCredentialProvider(keyStore),
    reference, { endpoint, localNodeId, signal })
  const proof = await requestDeviceChallengeProtocol(endpoint, { deviceId: reference.deviceId, nodeId: localNodeId,
    credentialId: reference.credentialId }, signer.proof, fetch, signal, DEVICE_UI_SESSION_CHALLENGE)
  const session = await fetch(endpoint + DEVICE_UI_SESSION, { method: 'POST', headers: { 'X-Shadow-Device-Proof': proof }, signal })
  assert.equal(session.status, 200)
  return (await session.json()).token as string
}

async function runElectron(folder: string, size: number, endpoint: string, token: string, disconnect: () => Promise<void>) {
  // Windows GUI Electron does not reliably inherit stdin. The disposable host
  // reads this once before loading any page; no token on argv or in Vue.
  await writeFile(join(root, 'fixture-grant.json'), JSON.stringify({ endpoint, token, folder, size }),
    { flag: 'wx', mode: 0o600 })
  const electron = spawn(createRequire(import.meta.url)('electron'), ['electron.cjs'], { stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(electron, 'close')
  try {
    let ready = false, disconnected = false
    for await (const line of createInterface({ input: electron.stdout })) {
      if (line === 'PAIRED_STREAM_OK') {
        ready = true
        await disconnect()
      }
      if (line === 'PAIRED_DISCONNECTED') disconnected = true
    }
    assert.equal((await closed)[0], 0)
    assert(ready && disconnected)
  } finally {
    if (electron.exitCode === null && !electron.signalCode) electron.kill('SIGKILL')
    await closed
  }
}

async function run() {
  const workspace = join(root, 'home'), files = join(root, 'files'), ui = join(root, 'ui')
  for (const path of [workspace, files, ui]) await mkdir(path)
  await writeFile(join(ui, 'index.html'), '<!doctype html><title>Child workbench transport fixture</title><body></body>')
  const bytes = Buffer.alloc(4 * 1024 * 1024)
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
  await writeFile(join(files, 'media.mp4'), bytes)
  const configPath = join(root, 'main.json')
  const config = { agent: { workspace, model: 'fixture@openai', sessionStorage: 'sqlite' },
    providers: { openai: { apiKey: 'synthetic-unused', baseUrl: 'http://127.0.0.1:1/v1' } },
    network: { proxyEnabled: false }, channels: {}, mcp: {}, learning: { enabled: false } }
  await writeFile(configPath, JSON.stringify(config))
  const port = await availablePort(), launchCredential = randomUUID()
  const allowed = new Set([origin(port)])
  const request = globalThis.fetch
  globalThis.fetch = (input, init) => {
    assert(allowed.has(new URL(input instanceof Request ? input.url : input).origin), 'non-fixture fetch')
    return request(input, { ...init, redirect: 'error' })
  }
  const admin = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(origin(port) + path, { method, signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${launchCredential}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert(response.ok, `${path}: ${response.status}`)
    return response.json()
  }
  const { startMainRuntime } = await import('../../../src/runtime/main/start.ts')
  const main = await startMainRuntime(ConfigSchema.parse(config), { configPath, localNodeId: 'electron-main',
    clusterSnapshotPath: join(root, 'devices', 'registry.json'), gateway: { host, port, launchCredential },
    ...(mode === 'integrated' && { iroh: { host, keyStore: memoryStore() } }) })
  type Bridge = Awaited<ReturnType<typeof import('../../../scripts/iroh-lab/bridge.ts').createLoopbackBridge>>
  let bridge: Bridge | undefined
  try {
    await main.ready
    const { folder } = await admin('/projects/default/api/folders/register', 'POST', { path: files })
    const workbench = runElectron.bind(null, folder.id, bytes.length)
    if (mode === 'integrated') {
      const { integrated } = await import('./iroh-integrated.ts')
      await integrated(root, memoryStore(), allowed, admin, workbench)
    } else {
      const devicePort = await availablePort()
      assert.notEqual(port, devicePort)
      const state = await admin('/nodes/v1/network', 'PUT', { version: 1, enabled: true, host, port: devicePort, allowInsecureLocalTransport: true })
      assert.equal(state.endpoint, origin(devicePort))
      if (mode === 'bridge') {
        const { createLoopbackBridge } = await import('../../../scripts/iroh-lab/bridge.ts')
        bridge = await createLoopbackBridge(devicePort)
      }
      const endpoint = origin(bridge?.port ?? devicePort)
      allowed.add(endpoint)
      for (const path of ['/local/v1/readiness', '/api/projects']) assert.equal((await fetch(endpoint + path)).status, 404)
      const token = await grant(endpoint, admin)
      await workbench(endpoint, token, async () => {
        if (bridge) {
          const stats = bridge.stats()
          console.log('PAIRED_BRIDGE', JSON.stringify(stats))
          assert(stats.active > 0 && stats.tx > 0 && stats.rx >= 3 * 1024 * 1024)
          assert(stats.queuePeak <= 128 * 1024, 'expected at most one chunk past the socket high water mark')
          const closing = bridge
          bridge = undefined
          await closing.close()
          assert.equal(closing.stats().active, 0)
        } else await admin('/nodes/v1/network', 'PUT', { version: 1, enabled: false, host, port: devicePort, allowInsecureLocalTransport: true })
      })
    }
  } finally {
    try { await bridge?.close() } finally { await main.shutdown(); await main.finished }
  }
  console.log('PAIRED_WORKBENCH_OK', mode)
}
await run()
