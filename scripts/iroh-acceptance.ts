/** node --import tsx scripts/iroh-acceptance.ts local [seconds] [--restart | --reconnect | --crash (loopback only)] [--sqlite]
 * Or run main <IPv4> [seconds] [--restart | --reconnect | --crash (loopback only)] [--sqlite] first. Via a trusted channel, set its
 * printed IROH_ACCEPT_MAIN on child <IPv4> [seconds], then copy only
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
const prepared = process.argv.includes('--prepared')
const crash = process.argv.includes('--crash')
const restart = crash || process.argv.includes('--restart')
const host = mode === 'local' ? loopback : address
const seconds = Number((mode === 'local' ? address : timeout) ?? 240)
const longIdle = mode !== 'child' && process.argv.includes('--long-idle')
const reconnect = mode !== 'child' && process.argv.includes('--reconnect')
const dpapi = process.argv.includes('--dpapi')
const target = process.env.IROH_ACCEPT_MAIN
const log = console.log.bind(console)
const idPattern = /^[a-f0-9]{64}$/
const stage = { main: 'startup', child: 'startup' }
class ControlError extends Error {}
function control<T>(operation: Promise<T>) {
  return operation.catch(() => { throw new ControlError() })
}
function category(error: unknown) {
  if (error instanceof ControlError) return 'control-io'
  if (error instanceof assert.AssertionError) return 'assertion'
  if (!(error instanceof Error)) return 'runtime'
  if (error.name === 'TimeoutError') return 'request-timeout'
  if (error.name === 'AbortError') return 'aborted'
  if (['timeout', 'interrupted', 'unhandled', 'HTTP failure'].includes(error.message)) return error.message
  if (error.message === 'Opening handshake has timed out') return 'handshake-timeout'
  if (error.message === 'fetch failed') return 'fetch-failed'
  const code = (error as NodeJS.ErrnoException).code
  return code && ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES', 'ECONNRESET', 'ETIMEDOUT'].includes(code) ? code : 'runtime'
}
const lifetime = new AbortController()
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
    lifetime.signal.throwIfAborted()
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
  await control(sender.writeAll(Buffer.from(text)))
  await control(sender.finish())
}
async function receive(stream: BiStream, limit: number) {
  return Buffer.from(await control(stream.recv.readToEnd(limit))).toString()
}
async function main(root: string, ep: Endpoint, pinned: Promise<string>) {
  stage.main = 'control-handshake'
  const next = await control(ep.acceptNext())
  assert(next)
  const conn = await control((await control(next.accept())).connect())
  assert.equal(conn.remoteId().toString(), await pinned)
  assert(Buffer.from(conn.alpn()).equals(SHADOW_ALPN))
  const stream = await control(conn.acceptBi())
  const fingerprint = await receive(stream, 64)
  assert.match(fingerprint, /^sha256:[\w-]{43}$/)
  stage.main = 'pairing'
  log('[main] verified pinned recipient; starting isolated Main')
  const { startMainRuntime } = await import('../src/runtime/main/start.ts')
  const { ConfigSchema } = await import('../src/config/schema.ts')
  const home = join(root, 'home')
  await mkdir(home)
  const configPath = join(root, 'fixture.json')
  const raw = { agent: { workspace: home, model: 'fixture@openai', sessionStorage: process.argv.includes('--sqlite') ? 'sqlite' : 'jsonl' }, network: { proxyEnabled: false },
    providers: { openai: { baseUrl: 'http://127.0.0.1:1/v1' } }, channels: {}, mcp: {}, learning: { enabled: false } }
  await writeFile(configPath, JSON.stringify(raw))
  const port = await freePort(), launchCredential = randomUUID()
  const json = api(`http://${loopback}:${port}`, `Bearer ${launchCredential}`)
  const options = { configPath, localNodeId: 'acceptance-main',
    clusterSnapshotPath: join(root, 'devices', 'registry.v1.json'), gateway: { host: loopback, port, launchCredential },
    iroh: { keyStore: await store(join(root, 'devices')), host } }
  const fixture = crash ? await import('./iroh-lab/crash-main.ts') : undefined
  lifetime.signal.throwIfAborted()
  let currentHost = fixture ? fixture.crashableMain(options) : startMainRuntime(ConfigSchema.parse(raw), options)
  const release = Promise.withResolvers<void>()
  const stop = async () => {
    release.resolve()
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
    let runtime = await currentHost
    await runtime.ready
    lifetime.signal.throwIfAborted()
    await settledNetwork('disabled')
    if (prepared) {
      // Forward just the synthetic v1 presentation over the pinned lab channel.
      // Do not expose an HTTP listener or an unencrypted PIN on the LAN.
      const port = await freePort()
      await json('/nodes/v1/network', 'PUT', { version: 1, enabled: true, host: loopback, port, allowInsecureLocalTransport: true })
      const offer = await json<{ offerId: string; pin: string }>('/pair/v1/offers', 'POST', undefined, 201)
      await send(stream, JSON.stringify({ ...offer, port }))
      const pairing = await control(conn.acceptBi())
      const response = await fetch(`http://${loopback}:${port}/pair/v1/present`, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: await receive(pairing, 4096), signal: lifetime.signal })
      assert(response.ok)
      await send(pairing, await response.text())
    } else {
      log('[main] enable Iroh')
      await json('/nodes/v1/iroh', 'PUT', { enabled: true })
      const encrypted = await settledNetwork('listening')
      if (mode === 'local') await exerciseUpgrade(root, json, encrypted.endpointId)
      log('[main] issue v2 offer')
      const { invitation } = await json<{ invitation: string }>('/pair/v2/offers', 'POST', undefined, 201)
      const { transport } = parseIrohInvitation(invitation)
      assert(!transport.relayUrl && transport.addresses?.some(a => a.startsWith(host + ':')))
      await send(stream, invitation)
    }
    log('[main] delivered; waiting for exact device fingerprint')
    type Pending = { pendingId: string; nodeId: string; deviceIdentityFingerprint: string }
    const pending = await until(async () => (await json<{ pending: Pending[] }>('/nodes/v1/pending')).pending.find(p => p.nodeId === nodeId))
    assert.equal(pending.deviceIdentityFingerprint, fingerprint)
    await json(`/nodes/v1/pending/${encodeURIComponent(pending.pendingId)}/approve`, 'POST', { version: 1, expectedDeviceIdentityFingerprint: fingerprint })
    if (prepared) {
      stage.main = 'prepare'
      const { prepareMain, finishMain } = await import('./iroh-prepare.ts')
      const registry = options.clusterSnapshotPath
      const listener = join(root, 'devices', 'device-network.v1.json')
      const before = await readFile(listener, 'utf8'), approval = await readFile(registry, 'utf8')
      const { mainId, offers } = await prepareMain(registry, { ...options.iroh, port: await freePort() })
      const exchange = await control(conn.openBi())
      await send(exchange, JSON.stringify({ mainId, offer: offers[0].offer }))
      await finishMain(registry, [await receive(exchange, 4096)], options.iroh)
      assert.equal(await readFile(registry, 'utf8'), approval)
      await runtime.shutdown()
      currentHost = startMainRuntime(ConfigSchema.parse(raw), options)
      runtime = await currentHost
      await runtime.ready
      assert.equal((await settledNetwork('listening')).endpointId, mainId)
      assert.equal((await json<{ state: string }>('/nodes/v1/network')).state, 'disabled')
      assert.equal(await readFile(listener, 'utf8'), before)
      log('[main] prepared legacy approval restored on Iroh only; original listener settings preserved')
    }
    // Simulate an approved but stranded Child. Recovery uses only the same
    // pinned Main; the new route must come from the authenticated workbench.
    if (!prepared) {
      const recovery = await control(conn.openBi())
      const fresh = await json<{ invitation: string }>('/pair/v2/offers', 'POST', undefined, 201)
      await send(recovery, fresh.invitation)
      assert.equal(await receive(recovery, 32), 'route-restored')
    }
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
    if (prepared) await json('/nodes/v1/network', 'PUT', legacy, 409)
    else {
      await json('/nodes/v1/network', 'PUT', legacy)
      await json('/nodes/v1/network', 'PUT', { ...legacy, enabled: false })
    }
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
    stage.main = 'subscription-barrier'
    const barrier = await control(conn.openBi())
    const action = restart ? 'restart' : reconnect ? 'reconnect' : 'read-verified'
    await send(barrier, action === 'read-verified' ? action : `${action}:${created.sessionId}`)
    assert.equal(await receive(barrier, 16), 'still-online')
    if (restart || reconnect) {
      stage.main = 'cycle-listener'
      const initial = await settledNetwork('listening')
      if (restart) await runtime.shutdown()
      else await json('/nodes/v1/iroh', 'PUT', { enabled: false })
      // Recreate a crashed Main immediately. Waiting for Child to notice first
      // would test only native idle expiry, not detection of a new listener.
      const disconnected = async () => {
        const offline = await control(conn.acceptBi())
        assert.equal(await receive(offline, 16), 'offline')
        return offline
      }
      const offline = crash ? undefined : await disconnected()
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
          // Only the normal restart has already initialized this process.
          if (crash) {
            const { initializeBackendNetwork } = await import('../src/execution/network/backend.ts')
            await initializeBackendNetwork(false)
          }
          // Gate only publication of Project.ready, not the actual gateway or connector.
          const gatewayReady = Promise.withResolvers<void>()
          lifetime.signal.throwIfAborted()
          currentHost = startProjectHost(ConfigSchema.parse(raw), options, async (config, deps) => {
            gatewayReady.resolve()
            const project = await createProjectRuntime(config, deps)
            return { ...project, ready: project.ready.then(() => release.promise) }
          })
          await Promise.race([gatewayReady.promise, currentHost])
        } else await json('/nodes/v1/iroh', 'PUT', { enabled: true })
        const resumed = await settledNetwork('listening')
        assert.equal(resumed.endpointId, initial.endpointId)
        stage.main = 'disconnect-barrier'
        const receipt = offline ?? await disconnected()
        if (crash) log('[main] detected loss of the killed Main process', { ms: Math.round(performance.now() - start) })
        if (restart) {
          stage.main = 'project-barrier'
          const observed = await control(conn.acceptBi())
          assert.equal(await receive(observed, 16), 'unavailable')
          release.resolve()
          await send(observed, 'released')
        }
        stage.main = 'host-ready'
        await (await currentHost).ready
        stage.main = 'await-rejoin'
        await send(receipt, 'enabled')
        const online = await control(conn.acceptBi())
        assert.equal(await receive(online, 16), 'rejoined')
        stage.main = 'rejoin-read'
        await until(async () => (await node())?.workdirs.find(w => w.online && w.workdirId === workdirId))
        const again = await json<{ content: string }>(`${project}/sessions/${encodeURIComponent(created.sessionId)}/preview?path=ready.txt`)
        assert.equal(again.content, `restarted:${fingerprint}`)
        assert.equal((await transportState()).peers[nodeId]?.path, 'direct')
        log('[main] original session read after reconnect', { changedPort: resumed.addresses[0] !== initial.addresses[0], ms: Math.round(performance.now() - start) })
        stage.main = 'verify-rejoin'
        await send(online, 'verified')
        const ready = await control(conn.acceptBi())
        assert.equal(await receive(ready, 16), 'ready-to-revoke')
      } finally { clearInterval(alive) }
    }
    stage.main = 'revoke'
    log('[main] Child read verified; revoking')
    const revoked = await json<{ state: string }>(`/nodes/v1/${nodeId}/revoke`, 'POST')
    assert.equal(revoked.state, 'revoked')
    stage.main = 'revoked-inventory'
    const after = await node()
    assert(!after || (after.connection === 'revoked' && !after.workdirs.some(w => w.online)))
    stage.main = 'disconnect-receipt'
    const receipt = await control(conn.acceptBi())
    assert.equal(await receive(receipt, 32), 'disconnected')
    stage.main = 'revoked-gateway'
    assert(!Object.hasOwn((await transportState()).peers, nodeId))
    await json('/api/projects')
    stage.main = 'final-receipt'
    await send(receipt, 'revoked')
    await control(conn.closed())
    log('[main] confirmed disconnect with gateway still up')
    stage.main = 'shutdown'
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
// all three snapshots again after a full restart, or resume their cursors.
async function observeRestart(base: string, desktop: Desktop, sessionId: string, fullRestart: boolean) {
  const { createLiveClient } = await import('../app/src/live-client.ts')
  const { parseSessionActivitySnapshot } = await import('../src/sessions/activity-snapshot.ts')
  const projectId = 'default', observed = Promise.withResolvers<void>()
  assert(sessionId)
  let generation = 0, unavailable = 0, restored = 0, failed = false
  let chat = 0, navigation = 0, activity = 0
  let currentSocket: WebSocket | undefined, closed: Promise<void> | undefined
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
        currentSocket = socket
        generation++
        closed = new Promise(resolve => socket.once('close', () => resolve()))
      })
      // ws implements the browser event subset consumed by createLiveClient;
      // its own typings narrow addEventListener to the four WS event names.
      return socket as unknown as globalThis.WebSocket
    },
    diagnostic({ stage, code }) { if (stage !== 'stream') log('[child] live retry', stage, code) },
    status({ phase }) { if (phase === 'error') failed = true },
  })
  const dispose = async () => client.dispose()
  shutdowns.add(dispose)
  const observer = { event() {}, reset() {} }
  await client.subscribe({ kind: 'projects' }, observer).ready()
  assert(client.canOpenConversation())
  const sessions = client.subscribe({ kind: 'sessions', projectId }, { ...observer, reset(reason) {
    if (generation > 1 && reason === 'project-removed') {
      unavailable = generation
      log('[child] retained subscription observed unavailable Project')
      observed.resolve()
    }
    if (reason === 'project-restored') {
      // No cached or partial snapshots may satisfy the post-restore checks.
      assert(chat === 1 && navigation === 1 && activity === 1 && !failed)
      restored = generation
    }
  } })
  const summary = client.subscribe({ kind: 'session-summary', projectId, scope: 'navigation' }, { ...observer, projectionSnapshot(snapshot) {
    const { data } = snapshot as { data: { sessions: { sessionId: string }[] } }
    assert(data.sessions.some(row => row.sessionId === sessionId))
    navigation = generation
  } })
  const stages = client.subscribe({ kind: 'session-stages', projectId }, { ...observer, projectionSnapshot(snapshot) {
    parseSessionActivitySnapshot((snapshot as { data: unknown }).data)
    activity = generation
  } })
  const conversation = client.subscribe({ kind: 'chat', projectId, sessionId }, { ...observer, conversationSnapshot(snapshot) {
    const { details, chat: view } = snapshot as { details: { sessionId: string }; chat: { history: unknown[] } }
    assert.equal(details.sessionId, sessionId)
    assert(Array.isArray(view.history))
    chat = generation
  }, conversationRefreshFailed() { failed = true } })
  const complete = (expected: number) => until(async () => {
    assert(!failed)
    assert(generation <= expected)
    if (generation === expected && chat === generation && navigation === generation && activity === generation) return true
  })
  await complete(1)
  log('[child] chat, navigation and activity subscribed')
  return {
    unavailable: observed.promise,
    async restored() {
      if (fullRestart) {
        await complete(2)
        assert(unavailable === 2 && restored === 2)
      }
      // A listener cycle preserves the epoch: cursor resume need not resend snapshots.
      await until(async () => generation >= 2 || undefined)
      await Promise.all([sessions, summary, stages, conversation].map(s => s.ready()))
      assert(generation === 2 && !failed && client.canOpenConversation())
      log('[child] chat, navigation and activity automatically restored on the same replacement WS')
    },
    beforeRevoke() {
      assert.equal(generation, 2)
      assert.equal(currentSocket?.readyState, WebSocket.OPEN)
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

function validTarget(destination: string) {
  const parts = destination.split('@')
  return parts.length === 2 && idPattern.test(parts[0]) && privateAddress(parts[1]) &&
    parts[1].startsWith(loopback + ':') === (host === loopback)
}

// An unavailable bridge may reject locally. An unanswered request isn't a
// rejection, and the desktop must not hand out its cached grant while offline.
async function assertOffline(base: string, desktop: Desktop, authorization: string, timeoutMs: number) {
  const started = performance.now()
  const signal = AbortSignal.timeout(timeoutMs)
  assert.equal(await desktop.request('grant'), null)
  signal.throwIfAborted()
  const response = await fetch(base + '/api/projects', { headers: { Authorization: authorization }, signal, redirect: 'error' })
    .catch(error => {
      signal.throwIfAborted()
      if (error instanceof TypeError && error.message === 'fetch failed') return null
      throw error
    })
  await response?.body?.cancel()
  assert(response === null || response.status === 401 || response.status === 403)
  log('[child] stale HTTP refused', { stage: stage.child, result: response?.status ?? 'disconnected', ms: Math.round(performance.now() - started) })
}

async function child(root: string, ep: Endpoint, destination: string) {
  const [id, addr] = destination.split('@')
  assert(validTarget(destination))
  const { EndpointAddr, EndpointId } = await import('@number0/iroh')
  const { ProtectedEd25519DeviceCredentialProvider } = await import('../src/cluster/device-credentials.ts')
  const { deriveRuntimePaths } = await import('../src/runtime/runtime-cli.ts')
  const { runChildPairingCli } = await import('../src/runtime/child-pairing-cli.ts')
  const { startProductionChildRuntime } = await import('../src/runtime/production-child.ts')
  const { ProcessManager } = await import('../src/execution/processes/manager.ts')
  const keyStore = await store(join(root, 'child-data'))
  const keyId = 'device-key-' + createHash('sha256').update(`${nodeId}:desktop-pair:0`).digest('hex')
  const identity = await new ProtectedEd25519DeviceCredentialProvider(keyStore).loadOrCreateKey(keyId, AbortSignal.timeout(5000))
  stage.child = 'control-handshake'
  const conn = await control(ep.connect(new EndpointAddr(EndpointId.fromString(id), undefined, [addr]), SHADOW_ALPN))
  assert.equal(conn.remoteId().toString(), id)
  const stream = await control(conn.openBi())
  await send(stream, identity.deviceIdentityFingerprint)
  log('[child] pinned sender; waiting for sealed invitation')
  // The operator may take longer than the native QUIC idle timeout to
  // compare public IDs. No application response is needed for these pings.
  const heartbeat = setInterval(() => {
    try { conn.sendDatagram(Buffer.from([0])) } catch { clearInterval(heartbeat) }
  }, 5000)
  const invitation = await receive(stream, 4096).finally(() => clearInterval(heartbeat))
  const rootPath = join(root, 'only-folder')
  await mkdir(rootPath)
  const dataDir = join(root, 'child-data'), bootstrap = join(root, 'bootstrap.json')
  const paths = deriveRuntimePaths(bootstrap, dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  const baseConfig = { version: 1 as const, mode: 'child' as const, localNodeId: nodeId, dataDir,
    allowDeviceHome: false, workdirs: [{ workdirId, rootPath, displayName: 'Acceptance only' }] }
  let mainId: string
  stage.child = 'pairing'
  log('[child] real pairing CLI')
  if (prepared) {
    const { offerId, pin, port } = JSON.parse(invitation)
    assert(Number.isInteger(port) && port >= 1024 && port <= 65535)
    const mainEndpoint = `http://${addr.split(':')[0]}:${port}`
    const original = JSON.stringify({ ...baseConfig, mainEndpoint, allowInsecureLocalTransport: true })
    await writeFile(bootstrap, original)
    async function* input() { yield JSON.stringify({ offerId, pin, displayName: 'Acceptance Child' }) }
    await runChildPairingCli(['--config', bootstrap], input(), () => {}, { keyStore, fetchPairing: async (url, init) => {
      assert.equal(String(url), mainEndpoint + '/pair/v1/present')
      const pairing = await control(conn.openBi())
      await send(pairing, String(init?.body))
      return new Response(await receive(pairing, 4096))
    } })
    stage.child = 'prepare'
    const reference = await readFile(paths.childCredentialPath, 'utf8')
    const exchange = await control(conn.acceptBi())
    const trusted = JSON.parse(await receive(exchange, 4096))
    mainId = trusted.mainId
    const { prepareChild } = await import('./iroh-prepare.ts')
    const { proof } = await prepareChild(bootstrap, mainId, trusted.offer, { keyStore })
    assert.equal(await readFile(bootstrap, 'utf8'), original)
    assert.equal(await readFile(paths.childCredentialPath, 'utf8'), reference)
    await send(exchange, proof)
    log('[child] independent transport prepared; original HTTP bootstrap and credential unchanged')
  } else {
    const { offerId, pin, transport } = parseIrohInvitation(invitation)
    mainId = transport.endpointId
    assert(!transport.relayUrl && transport.addresses?.every(a => a.split(':')[0] === addr.split(':')[0]))
    await writeFile(bootstrap, JSON.stringify({ ...baseConfig, mainEndpoint: `iroh://${mainId}` }))
    async function* input() { yield JSON.stringify({ offerId, pin, displayName: 'Acceptance Child', irohInvitation: invitation }) }
    await runChildPairingCli(['--config', bootstrap], input(), () => {}, { keyStore })
    const recovery = await control(conn.acceptBi())
    const fresh = await receive(recovery, 4096)
    const parsed = parseIrohInvitation(fresh)
    assert.equal(parsed.transport.endpointId, mainId)
    assert(!parsed.transport.relayUrl && parsed.transport.addresses?.every(a => a.split(':')[0] === addr.split(':')[0]))
    const bindingPath = join(dataDir, 'iroh-target.v1.json')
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
  }
  const config = JSON.parse(await readFile(bootstrap, 'utf8'))
  log('[child] start production connector')
  const processManager = new ProcessManager()
  processManager.spawn = async () => { throw new Error('No processes in acceptance') }
  const desktopChannel = new Desktop()
  lifetime.signal.throwIfAborted()
  const starting = startProductionChildRuntime(config, paths, { keyStore, desktopChannel, processManager })
  const stop = async () => (await starting).shutdown()
  shutdowns.add(stop)
  try {
    await (await starting).ready
    lifetime.signal.throwIfAborted()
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
    assert.equal(view.endpointId, mainId)
    const invite = await json<{ invitation: string }>('/pair/v2/offers', 'POST', undefined, 201)
    assert.equal(parseIrohInvitation(invite.invitation).transport.endpointId, view.endpointId)
    await json('/nodes/v1/iroh', 'PUT', { enabled: false }, 401)
    log('[child] can invite through Main, cannot administer the network')
    log('[child] Realtime WS ticket and subscribe')
    const path = '/api/live/ws'
    stage.child = 'ws-ticket'
    const ticket = await json<{ protocol: string; proof: string }>(path, 'POST')
    stage.child = 'ws-handshake'
    const live = new WebSocket(base.replace('http:', 'ws:') + path, [ticket.protocol, ticket.proof], { origin, handshakeTimeout: 10_000 })
    try {
      await once(live, 'open')
      stage.child = 'ws-subscribe'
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
      const barrier = await control(conn.acceptBi())
      const instruction = await receive(barrier, 512)
      const cycle = /^(restart|reconnect):([\w:.-]+)$/.exec(instruction)
      assert(instruction === 'read-verified' || cycle)
      await json('/api/projects')
      assert.equal((await status()).connection, 'connected')
      assert.equal(live.readyState, WebSocket.OPEN)
      stage.child = 'live-subscribe'
      const fullRestart = cycle?.[1] === 'restart'
      const subscriptions = cycle && await observeRestart(base, desktopChannel, cycle[2], fullRestart)
      stage.child = 'await-disconnect'
      await send(barrier, 'still-online')
      await closed
      await until(async () => (await status()).connection !== 'connected' ? true : undefined)
      let lastGrant = Authorization
      if (subscriptions) {
        stage.child = 'offline-http-2s'
        await assertOffline(base, desktopChannel, Authorization, 2000)
        stage.child = 'offline-receipt'
        const offline = await control(conn.openBi())
        await send(offline, 'offline')
        if (fullRestart) {
          stage.child = 'project-barrier'
          await subscriptions.unavailable
          const observed = await control(conn.openBi())
          await send(observed, 'unavailable')
          assert.equal(await receive(observed, 16), 'released')
        }
        stage.child = 'await-enabled'
        assert.equal(await receive(offline, 16), 'enabled')
        stage.child = 'rejoin-grant'
        await until(async () => (await status()).connection === 'connected' ? true : undefined)
        assert.equal((await status()).mainEndpoint, base)
        const next = await desktopChannel.request<string>('grant')
        assert(next && next !== grant)
        lastGrant = `ShadowDevice ${next}`
        await api(base, lastGrant)('/api/projects')
        // Check old authorization against a live, reconnected gateway, not a timeout.
        await json('/api/projects', 'GET', undefined, 401)
        stage.child = 'live-restore'
        await subscriptions.restored()
        await writeFile(join(rootPath, 'ready.txt'), `restarted:${identity.deviceIdentityFingerprint}`)
        stage.child = 'rejoin-receipt'
        const online = await control(conn.openBi())
        await send(online, 'rejoined')
        assert.equal(await receive(online, 16), 'verified')
        stage.child = 'pre-revoke'
        const ready = await control(conn.openBi())
        subscriptions.beforeRevoke()
        await send(ready, 'ready-to-revoke')
        stage.child = 'await-revocation'
        log('[child] reconnected; renewed grant works and old grant was refused')
        await until(async () => (await status()).connection !== 'connected' ? true : undefined)
      }
      stage.child = 'revoked-ws'
      await subscriptions?.revoked()
      stage.child = 'stale-http-8s'
      await assertOffline(base, desktopChannel, lastGrant, 8000)
      log('[child] socket closed, node disconnected, stale grant unavailable')
      stage.child = 'final-receipt'
      const receipt = await control(conn.openBi())
      await send(receipt, 'disconnected')
      assert.equal(await receive(receipt, 32), 'revoked')
      conn.close(0n, Buffer.from('receipt acknowledged'))
      stage.child = 'shutdown'
    } finally { live.terminate() }
  } finally { await stop(); shutdowns.delete(stop) }
}

async function run(root: string) {
  const endpoints: Endpoint[] = []
  let closing: Promise<void> | undefined
  const close = () => closing ??= Promise.all(endpoints.map(ep => ep.close())).then(() => {})
  shutdowns.add(close)
  async function open(accept: boolean) {
    const ep = await openDeviceEndpoint({ host, accept, port: 0, secretKey: randomBytes(32), signal: lifetime.signal })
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
  } finally {
    if (stage.main === 'shutdown') stage.main = 'endpoint-close'
    if (stage.child === 'shutdown') stage.child = 'endpoint-close'
    await close()
    shutdowns.delete(close)
  }
}

// Standalone CLI only. Set the environment before importing runtime services;
// report fixed stage labels, never arbitrary logs, response bodies or errors.
async function cli() {
  const lan = host === loopback ? [] : Object.values(networkInterfaces()).flat().filter(i => i && !i.internal && privateHost(i.address))
  if (!['main', 'child', 'local'].includes(mode) || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 1800 ||
    (restart && (mode === 'child' || reconnect || dpapi)) ||
    (crash && (prepared || host !== loopback || process.argv.includes('--restart'))) ||
    (mode === 'child' && (process.argv.includes('--sqlite') || process.argv.includes('--reconnect'))) ||
    (host !== loopback && (!lan.some(i => i?.address === host) || (mode === 'child' && lanHost() !== host))) ||
    (mode === 'child' && (!target || !validTarget(target)))) {
    log('Usage: local [seconds] [--restart | --reconnect | --crash (loopback only)] [--sqlite] | main <127.0.0.1 or local private IPv4> [seconds] [--restart | --reconnect | --crash (loopback only)] [--sqlite] | child <127.0.0.1 or default LAN IPv4> [seconds] with IROH_ACCEPT_MAIN')
    process.exit(2)
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), 'shadow-iroh-acceptance-'))
  const cwd = process.cwd()
  const abort = Promise.withResolvers<never>()
  const cancel = (reason: string) => { lifetime.abort(); abort.reject(new Error(reason)) }
  const timer = setTimeout(() => cancel('timeout'), seconds * 1000)
  process.once('SIGINT', () => cancel('interrupted'))
  process.once('SIGTERM', () => cancel('interrupted'))
  process.on('unhandledRejection', () => cancel('unhandled'))
  let running: Promise<void> | undefined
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
        log('Project startup failed', category(error))
      }
    }
    const original = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      assert(url.hostname === loopback && url.protocol === 'http:')
      return original(input, { ...init, redirect: 'error' })
    }
    running = run(root)
    await Promise.race([running, abort.promise])
    ok = true
  } catch (error) {
    log('Failure', mode === 'local' ? stage : stage[mode as 'main' | 'child'], category(error))
  } finally {
    clearTimeout(timer)
    lifetime.abort()
    if (!ok || shutdowns.size) {
      const drained = Promise.allSettled([running, ...[...shutdowns].map(stop => stop())])
      if (!await Promise.race([drained, delay(5000)])) { log('Failure cleanup timeout'); ok = false }
    }
    process.chdir(cwd)
    // On Windows, helper processes can briefly retain handles on the synthetic home.
    for (let attempt = 0; ; attempt++) {
      try { await rm(root, { recursive: true, force: true }); break }
      catch (error) {
        const reason = category(error)
        if (attempt >= 10 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(reason)) {
          log('Failure cleanup', reason); ok = false; break
        }
        await delay(250)
      }
    }
  }
  log(mode, ok ? 'PASS' : 'FAIL')
  process.exit(ok ? 0 : 1)
}
if (import.meta.main) await cli().catch(error => { log('Failure setup-or-cleanup', category(error)); process.exit(1) })
