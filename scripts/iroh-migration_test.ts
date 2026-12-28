// Both preparations pin a trusted Main; neither trusts bare HTTP as the
// source of its identity. The external relay boundary is simulated.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Endpoint, EndpointBuilder } from '@number0/iroh'
import WebSocket from 'ws'
import { ConfigSchema } from '../src/config/schema.ts'
import type { ProtectedDeviceKeyStore } from '../src/cluster/device-credentials.ts'
import { runChildPairingCli } from '../src/runtime/child-pairing-cli.ts'
import { runUpgrade } from '../src/runtime/child-upgrade-cli.ts'
import { startMainRuntime } from '../src/runtime/main/start.ts'
import { startProductionChildRuntime } from '../src/runtime/production-child.ts'
import { deriveRuntimePaths } from '../src/runtime/runtime-cli.ts'
import { withTempWorkspace } from '../src/testing/workspace.ts'
import { checkMain, finishMain, prepareChild, prepareMain } from './iroh-prepare.ts'
import { readMainCutover } from '../src/cluster/iroh-cutover.ts'

const host = '127.0.0.1'
const origin = 'http://127.0.0.1:5273'
async function freePort() {
  const server = createServer().listen(0, host)
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}
function memoryStore(): ProtectedDeviceKeyStore {
  const keys = new Map<string, Uint8Array>()
  return { providerId: 'test-only', load: async key => keys.get(key)?.slice() ?? null,
    async save(key, value) { keys.set(key, value.slice()) } }
}
class TestDesktop extends EventEmitter {
  connected = true
  private id = 0
  disconnect() { this.connected = false }
  send(message: { id: number; result: unknown }, done: (error: Error | null) => void) {
    this.emit(String(message.id), message.result)
    done(null)
  }
  async request(operation: 'grant' | 'readiness') {
    const id = ++this.id
    const reply = once(this, String(id), { signal: AbortSignal.timeout(5000) })
    this.emit('message', { type: 'shadow-child-control-v1', operation, id })
    return (await reply)[0]
  }
}

for (const migration of ['explicit', 'prepared'] as const)
test(`approved HTTP workspace survives ${migration} Iroh migration and first relay addition on the same live socket`,
  { timeout: 45_000 }, t => withTempWorkspace(async root => {
    const relayUrl = migration === 'prepared' ? 'https://relay.invalid:9443' : 'https://relay.invalid'
    const mainKeys = memoryStore(), keyStore = memoryStore()
    const dataDir = join(root, 'child'), folder = join(root, 'folder'), workspace = join(root, 'home')
    const configPath = join(root, 'main.json'), bootstrap = join(root, 'child.json')
    const originalEnv = process.env
    process.env = { ...originalEnv, GITHUB_COPILOT_TOKEN_DIR: join(root, 'empty-auth'), UI_DIST_DIR: join(root, 'ui'), VITE_DEV_URL: origin }
    t.after(() => { process.env = originalEnv })
    for (const dir of [folder, workspace, process.env.UI_DIST_DIR!]) await mkdir(dir)
    const gateway = { host, port: await freePort(), launchCredential: randomUUID() }
    const adminBase = `http://${host}:${gateway.port}`
    const fetchLocal = globalThis.fetch
    const rosters: string[][] = []
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin === 'https://relay.invalid:8443') {
        if (url.pathname === '/v1/sync') rosters.push(JSON.parse(String(init?.body)).endpoints)
        return Response.json({ ok: true })
      }
      assert.equal(url.hostname, host)
      return fetchLocal(input, { ...init, redirect: 'error' })
    })
    const raw = { agent: { workspace, sessionStorage: 'sqlite', model: 'fixture@openai' }, network: { proxyEnabled: false },
      providers: { openai: { baseUrl: 'http://127.0.0.1:1/v1' } }, channels: {}, mcp: {}, learning: { enabled: false } }
    await writeFile(configPath, JSON.stringify(raw))
    const registry = join(root, 'devices', 'registry.v1.json')
    const startMain = () => startMainRuntime(ConfigSchema.parse(raw), { configPath, gateway, localNodeId: 'fixture-main',
      clusterSnapshotPath: registry, iroh: { host, keyStore: mainKeys } })
    let main = await startMain()
    const nodeId = 'original-child', workdirId = 'original-folder'
    const paths = deriveRuntimePaths(bootstrap, dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
    const desktop = new TestDesktop()
    const startChild = async () => {
      const saved = JSON.parse(await readFile(bootstrap, 'utf8'))
      const child = await startProductionChildRuntime(saved, paths, { keyStore, desktopChannel: desktop })
      await child.ready
      return child
    }
    const json = async (path: string, body?: object, method = body ? 'POST' : 'GET') => {
      const response = await fetch(adminBase + path, { method, headers: { Authorization: `Bearer ${gateway.launchCredential}`,
        'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) })
      assert(response.ok, `${method} ${path}: ${response.status}`)
      return response.json()
    }
    const until = async (check: () => Promise<boolean>) => {
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(8000)])
      while (!await check()) await delay(40, undefined, { signal })
    }
    const ready = () => until(async () => (await json('/nodes/v1')).nodes.some((node: { nodeId: string; workdirs: { online: boolean; workdirId: string }[] }) =>
      node.nodeId === nodeId && node.workdirs.some(w => w.online && w.workdirId === workdirId)))
    let child: Awaited<ReturnType<typeof startChild>> | undefined, live: WebSocket | undefined
    try {
      await main.ready
      const legacy = { version: 1, host, port: await freePort(), enabled: true, allowInsecureLocalTransport: true }
      const address = `http://${host}:${legacy.port}`
      await json('/nodes/v1/network', legacy, 'PUT')
      const workdirs = [{ workdirId, displayName: 'Original', rootPath: folder }]
      await writeFile(bootstrap, JSON.stringify({ version: 1, mode: 'child', localNodeId: nodeId, dataDir, workdirs,
        mainEndpoint: address, allowInsecureLocalTransport: true, allowDeviceHome: false }))
      const { offerId, pin } = await json('/pair/v1/offers', undefined, 'POST')
      async function* input() { yield JSON.stringify({ offerId, pin, displayName: 'Existing Child' }) }
      await runChildPairingCli(['--config', bootstrap], input(), () => {}, { keyStore })
      const reference = await readFile(paths.childCredentialPath, 'utf8')
      const { pending } = await json('/nodes/v1/pending')
      assert.equal(pending.length, 1)
      await json(`/nodes/v1/pending/${pending[0].pendingId}/approve`, { version: 1,
        expectedDeviceIdentityFingerprint: JSON.parse(reference).deviceIdentityFingerprint })
      child = await startChild()
      await ready()
      const { sessionId } = await json('/projects/default/api/sessions/remote', { nodeId, workdirId, requestId: randomUUID() })
      const preview = `/projects/default/api/sessions/${encodeURIComponent(sessionId)}/preview?path=marker.txt`
      const checkFile = async () => {
        const marker = randomUUID()
        await writeFile(join(folder, 'marker.txt'), marker)
        assert.equal((await json(preview)).content, marker)
      }
      await checkFile()
      const path = '/nodes/v1/iroh'
      const legacyPath = join(root, 'devices', 'device-network.v1.json')
      const original = await readFile(bootstrap, 'utf8'), listener = await readFile(legacyPath, 'utf8')
      let endpointId: string
      if (migration === 'prepared') {
        const opts = { keyStore: mainKeys, host, port: await freePort() }
        const before = await readFile(registry, 'utf8')
        const { mainId, offers } = await prepareMain(registry, opts)
        endpointId = mainId
        assert.equal(await readMainCutover(join(root, 'devices')), null, 'partial C must not enable legacy ingress')
        await assert.rejects(checkMain(registry, opts), /incomplete/)
        const offer = offers[0].offer
        await assert.rejects(prepareChild(bootstrap, 'aa'.repeat(32), offer, { keyStore }), /trusted Main/)
        const { proof } = await prepareChild(bootstrap, mainId, offer, { keyStore })
        assert.deepEqual(await prepareChild(bootstrap, mainId, offer, { keyStore }), { nodeId, proof })
        for (const key of ['deviceSignature', 'peerSignature', 'approvedAt']) {
          const invalid = JSON.parse(Buffer.from(proof, 'base64url').toString())
          invalid[key] = key === 'approvedAt' ? new Date(0).toISOString() : 'A'.repeat(86)
          await assert.rejects(finishMain(registry, [Buffer.from(JSON.stringify(invalid)).toString('base64url')], opts), /matching signed proofs/)
        }
        await assert.rejects(finishMain(registry, [], opts), /matching signed proofs/)
        assert.deepEqual(await finishMain(registry, [proof], opts), { mainId, prepared: 1 })
        assert.deepEqual(await finishMain(registry, [proof], opts), { mainId, prepared: 1 })
        assert.deepEqual(await checkMain(registry, opts), { mainId, prepared: 1 })
        assert.equal(await readFile(registry, 'utf8'), before)
        assert.equal((await json('/nodes/v1/network')).endpoint, address)
        await checkFile()
        await child.shutdown()
        await main.shutdown()
        main = await startMain()
        await main.ready
        await until(async () => (await json(path)).state === 'listening')
        assert.equal((await json(path)).endpointId, mainId)
        for (const [route, method, body] of [['/nodes/v1/network', 'PUT', legacy], ['/pair/v1/offers', 'POST', {}]] as const) {
          const response = await fetch(adminBase + route, { method, body: JSON.stringify(body), headers: {
            Authorization: `Bearer ${gateway.launchCredential}`, 'Content-Type': 'application/json' } })
          assert.equal(response.status, 409)
          assert.equal((await response.json()).error, 'iroh_only')
        }
      } else {
        await child.shutdown()
        endpointId = (await json(path, { enabled: true }, 'PUT')).endpointId
        await runUpgrade(['--config', bootstrap, '--main-id', endpointId], keyStore)
        await json('/nodes/v1/network', { ...legacy, enabled: false }, 'PUT')
      }
      desktop.connected = true
      assert.equal((await json('/nodes/v1/network')).state, 'disabled')
      const oldPort = createConnection({ host, port: legacy.port })
      try {
        await assert.rejects(once(oldPort, 'connect', { signal: AbortSignal.timeout(5000) }), { code: 'ECONNREFUSED' })
      } finally { oldPort.destroy() }
      assert.equal(await readFile(paths.childCredentialPath, 'utf8'), reference)
      assert.deepEqual(JSON.parse(await readFile(bootstrap, 'utf8')).workdirs, workdirs)
      child = await startChild()
      await ready()
      assert.equal((await json(path)).peers[nodeId].path, 'direct')
      const { endpoint } = await desktop.request('readiness')
      assert.notEqual(endpoint, address)
      const grant = await desktop.request('grant')
      const ticket = await fetch(endpoint + '/api/live/ws', { method: 'POST', headers: { Origin: origin, Authorization: `ShadowDevice ${grant}` } })
      assert.equal(ticket.status, 200)
      const { protocol, proof } = await ticket.json()
      const ws = live = new WebSocket(endpoint.replace('http:', 'ws:') + '/api/live/ws', [protocol, proof], { origin, handshakeTimeout: 5000 })
      await once(ws, 'open')
      const openChat = async (id: number) => {
        const reply = once(ws, 'message', { signal: AbortSignal.timeout(5000) })
        const topic = { kind: 'chat', projectId: 'default', sessionId }
        ws.send(JSON.stringify({ type: 'openConversation', id, subscriptions: [{ topic }], conversations: [topic] }))
        const ack = JSON.parse(String((await reply)[0]))
        assert.equal(ack.id, id)
        assert.equal(ack.conversations[0].data.details.sessionId, sessionId)
      }
      await openChat(1)
      await checkFile()
      // Stub only the external service boundary, never the connected LAN streams.
      const status = () => [{ url: relayUrl + '/', isConnected: true }]
      t.mock.method(EndpointBuilder.prototype, 'bind', async () => ({ online: async () => {}, homeRelayStatus: status, close: async () => {} }))
      const attached = new Set<string>()
      t.mock.method(Endpoint.prototype, 'insertRelay', async function (this: Endpoint) { attached.add(this.id().toString()) })
      t.mock.method(Endpoint.prototype, 'homeRelayStatus', status)
      const request = { enabled: true, relayUrl, adminToken: randomUUID() }
      for (const id of [2, 3]) {
        assert.equal((await json(path, request, 'PUT')).relayState, 'online')
        await checkFile()
        await openChat(id)
        assert.equal(await desktop.request('grant'), grant)
      }
      await until(async () => attached.size === 2)
      const binding = await readFile(join(dataDir, 'iroh-target.v1.json'), 'utf8')
      assert(!binding.includes(request.adminToken))
      assert.equal(JSON.parse(binding).target.relayUrl, relayUrl)
      assert.deepEqual(new Set(rosters.at(-1)), attached)
      assert.equal((await json('/nodes/v1/pending')).pending.length, 0)
      const closed = once(ws, 'close', { signal: AbortSignal.timeout(5000) })
      await json(`/nodes/v1/${nodeId}/revoke`, undefined, 'POST')
      await closed
      await until(async () => rosters.at(-1)?.length === 1)
      assert.deepEqual(rosters.at(-1), [endpointId])
      if (migration === 'prepared') {
        assert.equal(await readFile(bootstrap, 'utf8'), original)
        assert.equal(await readFile(legacyPath, 'utf8'), listener)
        assert.equal(await readFile(paths.childCredentialPath, 'utf8'), reference)
        const saved = JSON.parse(await readFile(registry, 'utf8'))
        assert.equal(saved.nodes[0].state, 'revoked')
        assert(!JSON.stringify(saved).includes('irohEndpointId'))
      }
    } finally {
      live?.terminate()
      try { await child?.shutdown() } finally { await main.shutdown() }
    }
  }))
