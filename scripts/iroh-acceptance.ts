/** node --import tsx scripts/iroh-acceptance.ts local [seconds] [--restart | --reconnect]
 * Or run main <private IPv4> [seconds] first. Via a trusted channel, set its
 * printed IROH_ACCEPT_MAIN on child <private IPv4> [seconds], then copy only
 * Child's public ID to Main's printed child.txt. Require PASS on both hosts.
 * Each run needs fresh IDs. Only a single pinned QUIC exchange carries secrets.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, realpath, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import type { BiStream, Endpoint } from '@number0/iroh'
import type { ProtectedDeviceKeyStore } from '../src/cluster/device-credentials.ts'
import type { NodeInventoryResponse } from '../src/cluster/node-inventory.ts'
import { openDeviceEndpoint, lanHost, privateHost, privateAddress, localAddresses, SHADOW_ALPN } from '../src/network/iroh/endpoint.ts'
import { parseIrohInvitation } from '../src/network/iroh/admission.ts'

const loopback = '127.0.0.1'
const origin = 'http://127.0.0.1:5273'
const nodeId = 'iroh-acceptance-child', workdirId = 'acceptance-only'
const [mode, address, timeout] = process.argv.slice(2).filter(arg => !arg.startsWith('--'))
// Local only: keep the Project unpublished until the retained WS observes it unavailable.
const restart = process.argv.includes('--restart') ? {
  sessionId: '', release: Promise.withResolvers<void>(),
} : undefined
const host = mode === 'local' ? loopback : address
const seconds = Number((mode === 'local' ? address : timeout) ?? 240)
const longIdle = mode !== 'child' && process.argv.includes('--long-idle')
const reconnect = mode !== 'child' && process.argv.includes('--reconnect')
const dpapi = process.argv.includes('--dpapi')
const target = process.env.IROH_ACCEPT_MAIN
const log = console.log.bind(console)
const idPattern = /^[a-f0-9]{64}$/
const shutdowns = new Set<() => Promise<void>>()
async function store(directory: string): Promise<ProtectedDeviceKeyStore> {
  if (dpapi) {
    assert.equal(process.platform, 'win32', 'DPAPI requires Windows')
    assert.match(process.cwd(), /shadow-iroh-acceptance-[a-z0-9]{6}$/i)
    assert(directory.startsWith(join(process.cwd(), '/')))
    const { WindowsDpapiDeviceKeyStore } = await import('../src/cluster/protected-device-key-stores.ts')
    return new WindowsDpapiDeviceKeyStore(join(directory, 'credentials', 'protected'))
  }
  const values = new Map<string, Uint8Array>()
  return { providerId: 'acceptance-memory', load: async key => values.get(key)?.slice() ?? null,
    save: async (key, value) => { values.set(key, value.slice()) } }
}
async function until<T>(probe: () => Promise<T | undefined>): Promise<T> {
  for (;;) {
    const result = await probe()
    if (result !== undefined) return result
    await delay(150)
  }
}
async function freePort() {
  const server = createServer().listen(0, loopback)
  await once(server, 'listening')
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return addr.port
}
function api(base: string, Authorization: string) {
  return async function json<T>(path: string, method = 'GET', body?: unknown, status = 200): Promise<T> {
    const response = await fetch(base + path, { method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (response.status !== status) {
      const route = path.startsWith('/projects/default/api/sessions/') ? 'preview' : path.startsWith('/nodes/v1/pending/') ? 'approval' : path
      log(`${method} ${route}: unexpected HTTP ${response.status}, expected ${status}`)
      throw new Error('HTTP failure')
    }
    return response.json()
  }
}

// Use the actual host's dedicated listener, not a stand-alone upgrade plugin.
async function exerciseUpgrade(root: string, json: ReturnType<typeof api>, mainId: string) {
  const { runChildPairingCli } = await import('../src/runtime/child-pairing-cli.ts')
  const { runUpgrade } = await import('../src/runtime/child-upgrade-cli.ts')
  const { deriveRuntimePaths } = await import('../src/runtime/runtime-cli.ts')
  const legacy = { version: 1, enabled: true, host: loopback, port: await freePort(), allowInsecureLocalTransport: true }
  await json('/nodes/v1/network', 'PUT', legacy)
  const localNodeId = 'legacy-child', dataDir = join(root, 'legacy-home')
  const keyStore = await store(dataDir)
  const bootstrap = join(root, 'legacy.json')
  const initial = JSON.stringify({ version: 1, mode: 'child', localNodeId, dataDir,
    mainEndpoint: `http://${loopback}:${legacy.port}`, allowInsecureLocalTransport: true, workdirs: [] })
  await writeFile(bootstrap, initial)
  const paths = deriveRuntimePaths(bootstrap, dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  const { offerId, pin } = await json<{ offerId: string; pin: string }>('/pair/v1/offers', 'POST', undefined, 201)
  async function* input() { yield JSON.stringify({ offerId, pin, displayName: 'Legacy fixture' }) }
  await runChildPairingCli(['--config', bootstrap], input(), () => {}, { keyStore })
  const credential = await readFile(paths.childCredentialPath, 'utf8')
  const { pending } = await json<{ pending: { pendingId: string; nodeId: string; deviceIdentityFingerprint: string }[] }>('/nodes/v1/pending')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].nodeId, localNodeId)
  const fingerprint = JSON.parse(credential).deviceIdentityFingerprint
  assert(fingerprint && fingerprint === pending[0].deviceIdentityFingerprint)
  await json(`/nodes/v1/pending/${encodeURIComponent(pending[0].pendingId)}/approve`, 'POST', { version: 1, expectedDeviceIdentityFingerprint: fingerprint })
  const args = ['--config', bootstrap]
  await runUpgrade([...args, '--main-id', mainId], keyStore)
  const upgraded = await readFile(bootstrap, 'utf8')
  assert.equal(JSON.parse(upgraded).mainEndpoint, `iroh://${mainId}`)
  await json('/nodes/v1/network', 'PUT', { ...legacy, enabled: false })
  await assert.rejects(runUpgrade([...args, '--restore'], keyStore))
  assert.equal(await readFile(bootstrap, 'utf8'), upgraded)
  await json('/nodes/v1/network', 'PUT', legacy)
  await runUpgrade([...args, '--restore'], keyStore)
  assert.equal(await readFile(bootstrap, 'utf8'), initial)
  assert.equal(await readFile(paths.childCredentialPath, 'utf8'), credential)
  await json(`/nodes/v1/${localNodeId}/revoke`, 'POST')
  await json('/nodes/v1/network', 'PUT', { ...legacy, enabled: false })
  log('[main] approved HTTP Child upgraded; unavailable rollback refused; matching HTTP grant restored')
}

// Dedicated disposable endpoints, not the production cluster. Only short,
// pinned test exchanges (invitation delivery, recovery and revocation receipts).
async function send(stream: BiStream, text: string) {
  const sender = stream.send
  await sender.writeAll(Buffer.from(text))
  await sender.finish()
}
async function receive(stream: BiStream, limit: number) {
  return Buffer.from(await stream.recv.readToEnd(limit)).toString()
}
async function main(root: string, ep: Endpoint, pinned: Promise<string>) {
  const next = await ep.acceptNext()
  assert(next)
  const conn = await (await next.accept()).connect()
  assert.equal(conn.remoteId().toString(), await pinned)
  assert(Buffer.from(conn.alpn()).equals(SHADOW_ALPN))
  const stream = await conn.acceptBi()
  const fingerprint = await receive(stream, 64)
  assert.match(fingerprint, /^sha256:[\w-]{43}$/)
  log('[main] verified pinned recipient; starting isolated Main')
  const { startMainRuntime } = await import('../src/runtime/main/start.ts')
  const { ConfigSchema } = await import('../src/config/schema.ts')
  const home = join(root, 'home')
  await mkdir(home)
  const configPath = join(root, 'fixture.json')
  const raw = { agent: { workspace: home, model: 'fixture@openai' }, network: { proxyEnabled: false },
    providers: { openai: { baseUrl: 'http://127.0.0.1:1/v1' } }, channels: {}, mcp: {}, learning: { enabled: false } }
  await writeFile(configPath, JSON.stringify(raw))
  const port = await freePort(), launchCredential = randomUUID()
  const json = api(`http://${loopback}:${port}`, `Bearer ${launchCredential}`)
  const options = { configPath, localNodeId: 'acceptance-main',
    clusterSnapshotPath: join(root, 'devices', 'registry.v1.json'), gateway: { host: loopback, port, launchCredential },
    iroh: { keyStore: await store(join(root, 'devices')), host } }
  let currentHost = startMainRuntime(ConfigSchema.parse(raw), options)
  const runtime = await currentHost
  const stop = async () => {
    restart?.release.resolve()
    await (await currentHost).shutdown()
  }
  type State = { state: string; endpointId: string; addresses: string[] }
  const settledNetwork = (expected: 'disabled' | 'listening') => until(async () => {
    const state = await json<State>('/nodes/v1/iroh')
    if (state.state === 'starting') return
    assert.equal(state.state, expected)
    return state
  })
  shutdowns.add(stop)
  try {
    await runtime.ready
    await settledNetwork('disabled')
    log('[main] enable Iroh')
    await json('/nodes/v1/iroh', 'PUT', { enabled: true })
    const encrypted = await settledNetwork('listening')
    if (mode === 'local') await exerciseUpgrade(root, json, encrypted.endpointId)
    log('[main] issue v2 offer')
    const { invitation } = await json<{ invitation: string }>('/pair/v2/offers', 'POST', undefined, 201)
    const { transport } = parseIrohInvitation(invitation)
    assert(!transport.relayUrl && transport.addresses?.some(a => a.startsWith(host + ':')))
    await send(stream, invitation)
    log('[main] delivered; waiting for exact device fingerprint')
    type Pending = { pendingId: string; nodeId: string; deviceIdentityFingerprint: string }
    const pending = await until(async () => (await json<{ pending: Pending[] }>('/nodes/v1/pending')).pending.find(p => p.nodeId === nodeId))
    assert.equal(pending.deviceIdentityFingerprint, fingerprint)
    await json(`/nodes/v1/pending/${encodeURIComponent(pending.pendingId)}/approve`, 'POST', { version: 1, expectedDeviceIdentityFingerprint: fingerprint })
    // Simulate an approved but stranded Child. Recovery uses only the same
    // pinned Main; the new route must come from the authenticated workbench.
    const recovery = await conn.openBi()
    const fresh = await json<{ invitation: string }>('/pair/v2/offers', 'POST', undefined, 201)
    await send(recovery, fresh.invitation)
    assert.equal(await receive(recovery, 32), 'route-restored')
    assert.equal((await json<{ pending: Pending[] }>('/nodes/v1/pending')).pending.length, 0)
    log('[main] approved; waiting for online workdir')
    const node = async () => (await json<NodeInventoryResponse>('/nodes/v1')).nodes.find(n => n.nodeId === nodeId)
    await until(async () => {
      const child = await node()
      if (child?.connection === 'connected' && child.workdirs.some(w => w.online && w.workdirId === workdirId)) return child
    })
    const transportState = () => json<{ peers: Record<string, { path: string; rttMs?: number }> }>('/nodes/v1/iroh')
    const link = (await transportState()).peers[nodeId]
    assert.equal(link?.path, 'direct')
    log('[main] direct Iroh confirmed; open remote session and read Child marker')
    const project = '/projects/default/api'
    const created = await json<{ sessionId: string; folderId: string; workdir: { nodeId: string; workdirId: string } }>(
      `${project}/sessions/remote`, 'POST', { nodeId, workdirId, requestId: randomUUID() }, 201)
    assert.equal(created.workdir.nodeId, nodeId)
    assert.equal(created.workdir.workdirId, workdirId)
    await until(async () => (await json<{ entries: { name: string }[] }>(`${project}/folders/${created.folderId}/files`)).entries.find(e => e.name === 'ready.txt'))
    const preview = await json<{ content: string }>(`${project}/sessions/${encodeURIComponent(created.sessionId)}/preview?path=ready.txt`)
    assert.equal(preview.content, `subscribed:${fingerprint}`)
    // Changing the legacy LAN listener must never invalidate the encrypted
    // workspace grant or interrupt an existing execution stream.
    const legacy = { version: 1, enabled: true, host: loopback, port: await freePort(), allowInsecureLocalTransport: true }
    await json('/nodes/v1/network', 'PUT', legacy)
    await json('/nodes/v1/network', 'PUT', { ...legacy, enabled: false })
    if (longIdle) {
      log('[main] checking execution liveness across 195 seconds of inactivity')
      for (let i = 0; i < 39; ++i) {
        await delay(5000)
        conn.sendDatagram(Buffer.from([0]))
        assert.equal((await node())?.connection, 'connected')
      }
      const again = await json<{ content: string }>(`${project}/sessions/${encodeURIComponent(created.sessionId)}/preview?path=ready.txt`)
      assert.equal(again.content, preview.content)
    }
    if (restart) restart.sessionId = created.sessionId
    const barrier = await conn.openBi()
    await send(barrier, restart || reconnect ? 'reconnect' : 'read-verified')
    assert.equal(await receive(barrier, 16), 'still-online')
    if (restart || reconnect) {
      const initial = await settledNetwork('listening')
      if (restart) await runtime.shutdown()
      else await json('/nodes/v1/iroh', 'PUT', { enabled: false })
      const offline = await conn.acceptBi()
      assert.equal(await receive(offline, 16), 'offline')
      if (!restart) {
        assert.notEqual((await node())?.connection, 'connected')
        // Listener-only case: leave Main down through the first LAN lookup.
        await delay(2000)
      }
      const start = performance.now()
      const alive = setInterval(() => {
        try { conn.sendDatagram(Buffer.from([0])) } catch { clearInterval(alive) }
      }, 5000)
      try {
        if (restart) {
          log('[main] restarting isolated host; waiting for live subscription during Project startup')
          const { startProjectHost } = await import('../src/runtime/main/host.ts')
          const { createProjectRuntime } = await import('../src/runtime/main/project-runtime.ts')
          // startMainRuntime already initialized process networking. Rebuild the entire
          // host with the production factory, gating only publication of Project.ready.
          const gatewayReady = Promise.withResolvers<void>()
          currentHost = startProjectHost(ConfigSchema.parse(raw), options, async (config, deps) => {
            gatewayReady.resolve()
            const project = await createProjectRuntime(config, deps)
            return { ...project, ready: project.ready.then(() => restart.release.promise) }
          })
          await Promise.race([gatewayReady.promise, currentHost])
        } else await json('/nodes/v1/iroh', 'PUT', { enabled: true })
        const resumed = await settledNetwork('listening')
        assert.equal(resumed.endpointId, initial.endpointId)
        await (await currentHost).ready
        await send(offline, 'enabled')
        const online = await conn.acceptBi()
        assert.equal(await receive(online, 16), 'rejoined')
        await until(async () => (await node())?.workdirs.find(w => w.online && w.workdirId === workdirId))
        const again = await json<{ content: string }>(`${project}/sessions/${encodeURIComponent(created.sessionId)}/preview?path=ready.txt`)
        assert.equal(again.content, restart ? `restarted:${fingerprint}` : preview.content)
        assert.equal((await transportState()).peers[nodeId]?.path, 'direct')
        log('[main] original session read after reconnect', { changedPort: resumed.addresses[0] !== initial.addresses[0], ms: Math.round(performance.now() - start) })
        await send(online, 'verified')
      } finally { clearInterval(alive) }
    }
    log('[main] Child read verified; revoking')
    const revoked = await json<{ state: string }>(`/nodes/v1/${nodeId}/revoke`, 'POST')
    assert.equal(revoked.state, 'revoked')
    const after = await node()
    assert(!after || (after.connection === 'revoked' && !after.workdirs.some(w => w.online)))
    const receipt = await conn.acceptBi()
    assert.equal(await receive(receipt, 32), 'disconnected')
    assert(!Object.hasOwn((await transportState()).peers, nodeId))
    await json('/api/projects')
    await send(receipt, 'revoked')
    await conn.closed()
    log('[main] confirmed disconnect with gateway still up')
  } finally { await stop(); shutdowns.delete(stop) }
}

// Same endpoint discovery and grant path as desktop, without Electron.
class Desktop extends EventEmitter {
  connected = true
  private id = 0
  disconnect() { this.connected = false }
  send(message: object, done: (error: Error | null) => void) {
    const { id, result } = message as { id: number; result: unknown }
    this.emit(String(id), result)
    done(null)
  }
  async request<T>(operation: string): Promise<T> {
    const id = ++this.id
    const reply = once(this, String(id))
    this.emit('message', { type: 'shadow-child-control-v1', id, operation })
    return (await reply)[0]
  }
}

// No manual refresh or HTTP snapshot fallback: the original observers must receive
// all three read models again on the socket that saw the unavailable Project.
async function observeRestart(base: string, desktop: Desktop, fixture: NonNullable<typeof restart>) {
  const { createLiveClient } = await import('../app/src/live-client.ts')
  const { parseSessionActivitySnapshot } = await import('../src/sessions/activity-snapshot.ts')
  const projectId = 'default', sessionId = fixture.sessionId
  assert(sessionId)
  let generation = 0, unavailable = 0, restored = 0, failed = false
  let chat = 0, navigation = 0, activity = 0
  let closed: Promise<void> | undefined
  const client = createLiveClient(base, {
    async ticket(url, signal) {
      assert.equal(url, base + '/api/live/ws')
      const grant = await desktop.request<string>('grant')
      if (!grant) return
      const response = await fetch(url, { method: 'POST', signal, redirect: 'error',
        headers: { Authorization: `ShadowDevice ${grant}`, Origin: origin } })
      if (!response.ok) { await response.body?.cancel(); return }
      const { protocol, proof } = await response.json()
      return [protocol, proof]
    },
    socket(url, protocols) {
      assert.equal(url, base.replace('http:', 'ws:') + '/api/live/ws')
      const socket = new WebSocket(url, protocols, { origin, handshakeTimeout: 10_000 })
      socket.on('error', () => {})
      socket.once('open', () => {
        generation++
        closed = new Promise(resolve => socket.once('close', () => resolve()))
      })
      // ws implements the browser event subset consumed by createLiveClient;
      // its own typings narrow addEventListener to the four WS event names.
      return socket as unknown as globalThis.WebSocket
    },
    status({ phase }) { if (phase === 'error') failed = true },
  })
  const dispose = async () => client.dispose()
  shutdowns.add(dispose)
  const observer = { event() {}, reset() {} }
  await client.subscribe({ kind: 'projects' }, observer).ready()
  assert(client.canOpenConversation())
  client.subscribe({ kind: 'sessions', projectId }, { ...observer, reset(reason) {
    if (generation > 1 && reason === 'project-removed') {
      unavailable = generation
      log('[child] retained subscription observed unavailable Project')
      fixture.release.resolve()
    }
    if (reason === 'project-restored') {
      // No cached or partial snapshots may satisfy the post-restore checks.
      assert(chat === 1 && navigation === 1 && activity === 1 && !failed)
      restored = generation
    }
  } })
  client.subscribe({ kind: 'session-summary', projectId, scope: 'navigation' }, { ...observer, projectionSnapshot(snapshot) {
    const { data } = snapshot as { data: { sessions: { sessionId: string }[] } }
    assert(data.sessions.some(row => row.sessionId === sessionId))
    navigation = generation
  } })
  client.subscribe({ kind: 'session-stages', projectId }, { ...observer, projectionSnapshot(snapshot) {
    parseSessionActivitySnapshot((snapshot as { data: unknown }).data)
    activity = generation
  } })
  client.subscribe({ kind: 'chat', projectId, sessionId }, { ...observer, conversationSnapshot(snapshot) {
    const { details, chat: view } = snapshot as { details: { sessionId: string }; chat: { history: unknown[] } }
    assert.equal(details.sessionId, sessionId)
    assert(Array.isArray(view.history))
    chat = generation
  }, conversationRefreshFailed() { failed = true } })
  const complete = () => until(async () => {
    assert(!failed)
    if (generation && chat === generation && navigation === generation && activity === generation) return generation
  })
  assert.equal(await complete(), 1)
  log('[child] chat, navigation and activity subscribed')
  return {
    async restored() {
      const current = await complete()
      assert(current === 2 && current === unavailable && restored === current)
      log('[child] chat, navigation and activity automatically restored on the same replacement WS')
    },
    async revoked() {
      assert(closed)
      await closed
      assert.equal(generation, 2)
      await dispose()
      shutdowns.delete(dispose)
    },
  }
}

async function child(root: string, ep: Endpoint, destination: string) {
  const [id, addr, extra] = destination.split('@')
  assert(!extra && idPattern.test(id) && privateAddress(addr) && addr.startsWith(loopback + ':') === (mode === 'local'))
  const { EndpointAddr, EndpointId } = await import('@number0/iroh')
  const { ProtectedEd25519DeviceCredentialProvider } = await import('../src/cluster/device-credentials.ts')
  const { deriveRuntimePaths } = await import('../src/runtime/runtime-cli.ts')
  const { runChildPairingCli } = await import('../src/runtime/child-pairing-cli.ts')
  const { startProductionChildRuntime } = await import('../src/runtime/production-child.ts')
  const { ProcessManager } = await import('../src/execution/processes/manager.ts')
  const keyStore = await store(join(root, 'child-data'))
  const keyId = 'device-key-' + createHash('sha256').update(`${nodeId}:desktop-pair:0`).digest('hex')
  const identity = await new ProtectedEd25519DeviceCredentialProvider(keyStore).loadOrCreateKey(keyId, AbortSignal.timeout(5000))
  const conn = await ep.connect(new EndpointAddr(EndpointId.fromString(id), undefined, [addr]), SHADOW_ALPN)
  assert.equal(conn.remoteId().toString(), id)
  const stream = await conn.openBi()
  await send(stream, identity.deviceIdentityFingerprint)
  log('[child] pinned sender; waiting for sealed invitation')
  // The operator may take longer than the native QUIC idle timeout to
  // compare public IDs. No application response is needed for these pings.
  const heartbeat = setInterval(() => {
    try { conn.sendDatagram(Buffer.from([0])) } catch { clearInterval(heartbeat) }
  }, 5000)
  const irohInvitation = await receive(stream, 4096).finally(() => clearInterval(heartbeat))
  const { offerId, pin, transport } = parseIrohInvitation(irohInvitation)
  assert(!transport.relayUrl && transport.addresses?.every(a => a.split(':')[0] === addr.split(':')[0]))
  const rootPath = join(root, 'only-folder')
  await mkdir(rootPath)
  const config = { version: 1 as const, mode: 'child' as const, localNodeId: nodeId, mainEndpoint: `iroh://${transport.endpointId}`,
    dataDir: join(root, 'child-data'), allowDeviceHome: false, workdirs: [{ workdirId, rootPath, displayName: 'Acceptance only' }] }
  const bootstrap = join(root, 'bootstrap.json')
  await writeFile(bootstrap, JSON.stringify(config))
  const paths = deriveRuntimePaths(bootstrap, config.dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  async function* input() { yield JSON.stringify({ offerId, pin, displayName: 'Acceptance Child', irohInvitation }) }
  log('[child] real pairing CLI')
  await runChildPairingCli(['--config', bootstrap], input(), () => {}, { keyStore })
  const recovery = await conn.acceptBi()
  const fresh = await receive(recovery, 4096)
  const parsed = parseIrohInvitation(fresh)
  assert.equal(parsed.transport.endpointId, transport.endpointId)
  const bindingPath = join(config.dataDir, 'iroh-target.v1.json')
  const binding = JSON.parse(await readFile(bindingPath, 'utf8'))
  const reference = await readFile(paths.childCredentialPath, 'utf8')
  await writeFile(bindingPath, JSON.stringify({ ...binding, target: { ...binding.target, addresses: [host + ':1'] } }))
  async function* resume() { yield JSON.stringify({ offerId: parsed.offerId, pin: parsed.pin, displayName: 'Acceptance Child', irohInvitation: fresh }) }
  log('[child] restore stale route without replacing approval')
  await runChildPairingCli(['--config', bootstrap, '--re-pair'], resume(),
    text => assert.equal(JSON.parse(text).state, 'route-restored'), { keyStore })
  assert.deepEqual(JSON.parse(await readFile(bindingPath, 'utf8')), binding)
  assert.equal(await readFile(paths.childCredentialPath, 'utf8'), reference)
  await send(recovery, 'route-restored')
  log('[child] start production connector')
  const processManager = new ProcessManager()
  processManager.spawn = async () => { throw new Error('No processes in acceptance') }
  const desktopChannel = new Desktop()
  const runtime = await startProductionChildRuntime(config, paths, { keyStore, desktopChannel, processManager })
  const stop = () => runtime.shutdown()
  shutdowns.add(stop)
  try {
    await runtime.ready
    const status = () => desktopChannel.request<{ connection: string; mainEndpoint: string }>('status')
    const { mainEndpoint: base } = await until(async () => {
      const state = await status()
      if (state?.connection === 'connected') return state
    })
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)
    log('[child] desktop grant and workspace HTTP')
    const grant = await desktopChannel.request<string>('grant')
    assert(grant)
    const Authorization = `ShadowDevice ${grant}`
    const json = api(base, Authorization)
    const projects = await json<{ projects: { id: string }[] }>('/api/projects')
    assert(projects.projects.some(p => p.id === 'default'))
    await json('/projects/default/api/sessions')
    const view = await json<{ endpointId: string }>('/nodes/v1/iroh')
    assert.equal(view.endpointId, transport.endpointId)
    const invite = await json<{ invitation: string }>('/pair/v2/offers', 'POST', undefined, 201)
    assert.equal(parseIrohInvitation(invite.invitation).transport.endpointId, view.endpointId)
    await json('/nodes/v1/iroh', 'PUT', { enabled: false }, 401)
    log('[child] can invite through Main, cannot administer the network')
    log('[child] Realtime WS ticket and subscribe')
    const path = '/api/live/ws'
    const ticket = await json<{ protocol: string; proof: string }>(path, 'POST')
    const live = new WebSocket(base.replace('http:', 'ws:') + path, [ticket.protocol, ticket.proof], { origin, handshakeTimeout: 10_000 })
    try {
      await once(live, 'open')
      assert.equal(live.protocol, ticket.protocol)
      const message = once(live, 'message')
      live.send(JSON.stringify({ type: 'subscribe', id: 1, subscriptions: [{ topic: { kind: 'projects' } }] }))
      const reply = JSON.parse((await message)[0].toString())
      assert.equal(reply.type, 'subscribed')
      assert.equal(reply.id, 1)
      assert.equal(reply.added[0].topic.kind, 'projects')
      const closed = new Promise<void>(resolve => live.once('close', () => resolve()))
      live.on('error', () => {}) // transport reset expected at revocation
      log('[child] subscribed; publish marker and wait for disconnect')
      await writeFile(join(rootPath, 'ready.tmp'), `subscribed:${identity.deviceIdentityFingerprint}`)
      await rename(join(rootPath, 'ready.tmp'), join(rootPath, 'ready.txt'))
      const barrier = await conn.acceptBi()
      const instruction = await receive(barrier, 16)
      assert(instruction === 'read-verified' || instruction === 'reconnect')
      await json('/api/projects')
      assert.equal((await status()).connection, 'connected')
      assert.equal(live.readyState, WebSocket.OPEN)
      const subscriptions = restart && await observeRestart(base, desktopChannel, restart)
      await send(barrier, 'still-online')
      await closed
      await until(async () => (await status()).connection !== 'connected' ? true : undefined)
      let lastGrant = Authorization
      if (instruction === 'reconnect') {
        const offline = await conn.openBi()
        await send(offline, 'offline')
        assert.equal(await receive(offline, 16), 'enabled')
        await until(async () => (await status()).connection === 'connected' ? true : undefined)
        assert.equal((await status()).mainEndpoint, base)
        const next = await desktopChannel.request<string>('grant')
        assert(next && next !== grant)
        lastGrant = `ShadowDevice ${next}`
        await api(base, lastGrant)('/api/projects')
        // Check old authorization against a live, reconnected gateway, not a timeout.
        await json('/api/projects', 'GET', undefined, 401)
        if (subscriptions) {
          await subscriptions.restored()
          await writeFile(join(rootPath, 'ready.txt'), `restarted:${identity.deviceIdentityFingerprint}`)
        }
        const online = await conn.openBi()
        await send(online, 'rejoined')
        assert.equal(await receive(online, 16), 'verified')
        log('[child] reconnected; renewed grant works and old grant was refused')
        await until(async () => (await status()).connection !== 'connected' ? true : undefined)
      }
      await subscriptions?.revoked()
      const response = await fetch(base + '/api/projects', { headers: { Authorization: lastGrant }, signal: AbortSignal.timeout(8000), redirect: 'error' })
        .catch(error => { if (error instanceof TypeError && error.message === 'fetch failed') return null; throw error })
      assert(response === null || response.status === 401 || response.status === 403)
      log('[child] socket closed, node disconnected, stale grant unavailable')
      const receipt = await conn.openBi()
      await send(receipt, 'disconnected')
      assert.equal(await receive(receipt, 32), 'revoked')
      conn.close(0n, Buffer.from('receipt acknowledged'))
    } finally { live.terminate() }
  } finally { await stop(); shutdowns.delete(stop) }
}

async function run(root: string) {
  const endpoints: Endpoint[] = []
  async function open(accept: boolean) {
    const ep = await openDeviceEndpoint({ host, accept, secretKey: randomBytes(32) })
    endpoints.push(ep)
    return ep
  }
  try {
    if (mode === 'child') {
      const ep = await open(false)
      log(`CHILD_PUBLIC_ID=${ep.id()}`)
      return await child(root, ep, target!)
    }
    const sender = await open(true)
    const addr = localAddresses(sender)[0]
    assert(addr)
    const destination = `${sender.id()}@${addr}`
    if (mode === 'local') {
      const receiver = await open(false)
      await Promise.all([main(root, sender, Promise.resolve(receiver.id().toString())), child(root, receiver, destination)])
    } else {
      const file = join(root, 'child.txt')
      log(`IROH_ACCEPT_MAIN=${destination}`)
      log(`Write verified CHILD_PUBLIC_ID here: ${file}`)
      const pinned = until(async () => {
        const value = await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error })
        if (value.trim()) { assert.match(value.trim(), idPattern); return value.trim() }
      })
      await main(root, sender, pinned)
    }
  } finally { await Promise.all(endpoints.map(ep => ep.close())) }
}

// Standalone CLI only. Set the environment before importing runtime services;
// report fixed stage labels, never arbitrary logs, response bodies or errors.
async function cli() {
  const lan = Object.values(networkInterfaces()).flat().filter(i => i && !i.internal && privateHost(i.address))
  if (!['main', 'child', 'local'].includes(mode) || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 1800 ||
    (restart && (mode !== 'local' || reconnect || dpapi)) ||
    (mode !== 'local' && !lan.some(i => i?.address === host)) || (mode === 'child' && (!target || lanHost() !== host))) {
    log('Usage: local [seconds] [--restart | --reconnect] | main <local private IPv4> [seconds] [--reconnect] | child <default LAN IPv4> [seconds] with IROH_ACCEPT_MAIN')
    process.exit(2)
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), 'shadow-iroh-acceptance-'))
  const cwd = process.cwd()
  const abort = Promise.withResolvers<never>()
  const timer = setTimeout(() => abort.reject(new Error('timeout')), seconds * 1000)
  process.once('SIGINT', () => abort.reject(new Error('interrupted')))
  process.once('SIGTERM', () => abort.reject(new Error('interrupted')))
  process.on('unhandledRejection', () => abort.reject(new Error('unhandled')))
  let ok = false
  try {
    for (const key of Object.keys(process.env)) {
      if (!/^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|LANG|SYSTEMDRIVE|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(key)) delete process.env[key]
    }
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR']) process.env[key] = root
    process.env.GITHUB_COPILOT_TOKEN_DIR = join(root, 'empty-auth')
    process.env.VITE_DEV_URL = origin
    process.env.UI_DIST_DIR = join(root, 'ui')
    await mkdir(process.env.UI_DIST_DIR)
    process.chdir(root)
    console.log = console.info = console.debug = console.warn = () => {}
    console.error = (label, error) => {
      if (label === '[projects:default] Startup failed' && error instanceof Error) {
        log('Project startup failed at', error.stack?.match(/src\/[\w/.-]+\.ts:\d+:\d+/g)?.slice(0, 3))
      }
    }
    const original = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      assert(url.hostname === loopback && url.protocol === 'http:')
      return original(input, { ...init, redirect: 'error' })
    }
    await Promise.race([run(root), abort.promise])
    ok = true
  } catch (error) {
    const location = error instanceof Error ? error.stack?.match(/iroh-acceptance\.ts:\d+:\d+/)?.[0] : undefined
    log('Failure', error instanceof Error && ['timeout', 'interrupted', 'unhandled'].includes(error.message) ? error.message : location ?? 'runtime')
  } finally {
    clearTimeout(timer)
    if (shutdowns.size) await Promise.race([Promise.allSettled([...shutdowns].map(stop => stop())), delay(5000)])
    process.chdir(cwd)
    // On Windows, helper processes can briefly retain handles on the synthetic home.
    try { await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }) }
    catch (error) { log('Cleanup required:', root, (error as NodeJS.ErrnoException).code); ok = false }
  }
  log(mode, ok ? 'PASS' : 'FAIL')
  process.exit(ok ? 0 : 1)
}
if (import.meta.main) await cli()
