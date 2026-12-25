import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import type { Connection, Endpoint } from '@number0/iroh'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { MainCluster } from '../../cluster/main-cluster.ts'
import type { IrohPairing } from '../../cluster/pairing-api.ts'
import type { ProtectedDeviceKeyStore } from '../../cluster/device-credentials.ts'
import { createPlatformDeviceKeyStore } from '../../cluster/protected-device-key-stores.ts'
import { serveGateway, type GatewayClientAddressRegistry, type GatewayServer } from '../../gateway/server.ts'
import type { GatewayPlugin } from '../../gateway/types.ts'
import { hashTicket, redeemRelayTicket, relayAdmin, relayOrigin, type IrohTarget } from '../../network/iroh/admission.ts'
import { createDeviceController, type DeviceController } from '../../network/iroh/controller.ts'
import { startDiscovery } from '../../network/iroh/discovery.ts'
import { DATA_ALPN, lanHost, loadEndpointKey, localAddresses, openDeviceEndpoint, SHADOW_ALPN } from '../../network/iroh/endpoint.ts'
import { receivePresentation } from '../../network/iroh/enrollment.ts'
import { serveApproved } from '../../network/iroh/transport.ts'
import type { MainRuntimeOptions } from './contracts.ts'

interface Settings {
  version: 1
  enabled: boolean
  slot: string
  id: string
  port: number
  relay?: { url: string; slot: string }
}
interface Options {
  app: Hono
  directory: string
  addresses: GatewayClientAddressRegistry
  owner: (req: Request) => Promise<boolean>
  viewer: (req: Request) => boolean
  invalidate: () => void
  guard: (req: Request) => Response | undefined
  overrides?: MainRuntimeOptions['iroh']
}
interface Runtime {
  endpoint: Endpoint
  controller: DeviceController
  lifetime: AbortController
  gateway: GatewayServer
  stopDiscovery: () => void
  host?: string
  relayBound: boolean
  relayError: boolean
  checking?: Promise<void>
}
const slotPattern = /^iroh-(main|admin)-[a-f0-9-]{36}$/
const id = (name: 'main' | 'admin') => `iroh-${name}-${randomUUID()}`
function parseConfig(config: Settings) {
  if (!config || config.version !== 1 || typeof config.enabled !== 'boolean' ||
    typeof config.id !== 'string' || !/^[0-9a-f]{64}$/.test(config.id) || !slotPattern.test(config.slot) ||
    !config.slot.startsWith('iroh-main-') || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
    Object.keys(config).some(k => !['version','enabled','slot','id','port','relay'].includes(k))) throw new Error('Invalid private device settings')
  if (config.relay !== undefined && (!config.relay || !slotPattern.test(config.relay.slot) ||
    !config.relay.slot.startsWith('iroh-admin-') || Object.keys(config.relay).length !== 2 ||
    relayOrigin(config.relay.url) !== config.relay.url)) throw new Error('Invalid relay reference')
  return config
}

function update(input: unknown, existing?: Settings) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid settings')
  const value = input as Record<string, unknown>
  if (typeof value.enabled !== 'boolean' || Object.keys(value).some(k => !['enabled','relayUrl','adminToken'].includes(k))) {
    throw new TypeError('Unexpected fields')
  }
  const relay = value.relayUrl === undefined ? existing?.relay?.url : value.relayUrl
  const token = value.adminToken
  if (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]{32,1024}$/.test(token) || !relay)) throw new TypeError('Invalid secret')
  if (relay != null && typeof relay !== 'string') throw new TypeError('Invalid origin')
  let url: string | undefined
  try { url = relay == null ? undefined : relayOrigin(relay) } catch { throw new TypeError('Invalid origin') }
  if (url && existing?.relay?.url !== url && !token) throw new TypeError('Administrator credential required')
  return { enabled: value.enabled, url, token }
}

/** No listener or key access on unconfigured hosts. The only TCP target is a
 * dedicated ephemeral device listener, never the ordinary Main gateway. */
export class MainIrohNetwork {
  private readonly file: string
  private settings?: Settings
  private runtime?: Runtime
  private suspended?: DeviceController
  private cluster?: MainCluster
  private invalid = false
  private failed = false
  private stopped = false
  private startup?: Promise<void>
  private starting = true
  private operation: Promise<unknown> = Promise.resolve()
  private readonly peers = new Map<Connection, string>()
  private readonly sockets = new Map<number, { socket: Socket; connection: Connection }>()
  private readonly listeners = new Set<number>()
  private readonly lifetime = new AbortController()
  private timer?: NodeJS.Timeout
  private lastSync = 0
  private pending = 0
  private refreshing = false
  private attemptedHost?: string

  constructor(private readonly options: Options) {
    this.file = join(options.directory, 'iroh-network.v1.json')
  }
  get enabled() { return !this.stopped && !!this.runtime }
  readonly pairing: IrohPairing = {
    issue: async (offer, signal, ticket) => {
      const active = this.runtime
      if (!active || this.stopped) throw new Error('Encrypted networking is disabled')
      const result = await active.controller.pairing.issue(offer, signal, ticket)
      if (this.runtime !== active) throw new Error('Network changed during invitation')
      return result
    },
    peer: request => this.runtime?.controller.pairing.peer(request),
    rejected: hash => this.runtime?.controller.pairing.rejected(hash),
  }

  /** An Iroh stream must also present a credential for the same approved node. */
  accepts = (request: Request, nodeId: string) => {
    const key = this.options.addresses.resolve(request)
    const node = this.cluster?.registry.getApprovedNodes().find(node => node.nodeId === nodeId)
    return key.startsWith('iroh:') ? !!node?.irohEndpointId && key === `iroh:${node.irohEndpointId}` && this.enabled
      : !!node && (!node.irohEndpointId || node.irohUpgrade === true)
  }

  isIroh(request: Request) { return this.options.addresses.resolve(request).startsWith('iroh:') }
  isListener(port: number | undefined) { return !!port && this.listeners.has(port) }
  guard(request: Request, socket: Socket): Response | undefined {
    const peer = this.sockets.get(socket.remotePort ?? -1)
    const incoming = this.runtime?.gateway.addr.port
    const nodeId = peer && this.peers.get(peer.connection)
    if (!this.enabled || !peer || !nodeId || peer.socket.destroyed || incoming !== socket.localPort ||
      peer.socket.remotePort !== incoming || socket.remoteAddress !== '127.0.0.1' ||
      !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(request.headers.get('host') ?? '') ||
      request.headers.get('authorization')?.toLowerCase().startsWith('bearer ') ||
      new URL(request.url).pathname === '/pair/v1/present') return new Response(null, { status: 404 })
    this.options.addresses.capture(request, { transport: 'iroh', hostname: peer.connection.remoteId().toString() })
    if (!this.accepts(request, nodeId)) return new Response(null, { status: 403 })
    return this.options.guard(request)
  }

  private serial<T>(fn: () => Promise<T>) {
    const result = this.operation.then(fn, fn)
    this.operation = result.catch(() => {})
    return result
  }
  private store(): ProtectedDeviceKeyStore {
    return this.options.overrides?.keyStore ?? createPlatformDeviceKeyStore(this.options.directory)
  }
  private async save(settings: Settings) {
    parseConfig(settings)
    await mkdir(this.options.directory, { recursive: true })
    const tmp = `${this.file}.${randomUUID()}.tmp`
    try {
      const file = await open(tmp, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(settings)); await file.sync() } finally { await file.close() }
      await rename(tmp, this.file)
      this.settings = settings
    } finally { await rm(tmp, { force: true }) }
  }

  /** Reserve the whole restore, including the initial file read, in the same
   * lane as writes and shutdown. Main does not join this promise at startup. */
  init(cluster: MainCluster): Promise<void> {
    if (this.startup) return this.startup
    if (this.stopped) return Promise.resolve()
    this.cluster = cluster
    const start = performance.now()
    this.startup = this.serial(async () => {
      const signal = this.lifetime.signal
      try {
        this.settings = parseConfig(JSON.parse(await readFile(this.file, { encoding: 'utf8', signal })))
      } catch (error) {
        if (!signal.aborted && (error as NodeJS.ErrnoException).code !== 'ENOENT') this.invalid = true
      }
      if (signal.aborted) return
      // Disabled listeners may still need to reconcile a withdrawn relay roster.
      if (this.settings && (this.settings.enabled || this.settings.relay)) {
        try { await this.activate(this.settings) }
        catch { if (!signal.aborted) this.failed = true }
      }
      if (signal.aborted) return
      this.starting = false
      this.timer = setInterval(() => this.refresh(), 5000).unref()
      if (this.invalid || this.failed || this.runtime || this.suspended) {
        const state = this.invalid || this.failed ? 'error' : this.runtime ? 'listening' : 'disabled'
        console.info('[iroh] ' + JSON.stringify({ phase: 'restore', state, durationMs: Math.round(performance.now() - start) }))
      }
    }).catch(() => {
      // A detached startup must never leave the settings UI stuck in starting.
      this.starting = false
      if (!this.stopped) this.failed = true
    })
    return this.startup
  }

  private refresh() {
    const active = this.runtime
    if (this.stopped || this.refreshing || !this.settings?.enabled || this.invalid) return
    if (active?.relayBound && Date.now() - this.lastSync > 120_000 && !active.checking) this.sync(active)
    if (this.options.overrides?.host) return
    const host = lanHost()
    if (!host && !this.settings.relay) return
    if (active?.relayBound) {
      if (host !== active.host) {
        active.host = host
        active.stopDiscovery()
        void active.endpoint.networkChange().then(() => {
          if (this.runtime === active && host === active.host) active.stopDiscovery = startDiscovery(active.endpoint)
        }).catch(() => {})
      }
      return
    }
    if (active?.host === host || (!active && this.failed && this.attemptedHost === host)) return
    this.refreshing = true
    void this.serial(async () => {
      if (this.settings?.enabled && !this.stopped) await this.activate(this.settings)
    }).catch(() => { this.failed = true }).finally(() => { this.refreshing = false })
  }

  private sync(active: Runtime) {
    this.lastSync = Date.now()
    active.checking = active.controller.reconcile().then(() => { active.relayError = false }, () => {
      active.relayError = true
    }).finally(() => { active.checking = undefined })
  }

  private async activate(settings: Settings, requireRelay = false) {
    await this.stop()
    this.lifetime.signal.throwIfAborted()
    if (!settings.enabled) {
      // Disabling must take effect locally even when the relay is unreachable.
      await this.save(settings)
      this.failed = false
      if (!settings.relay) return
    }
    this.attemptedHost = this.options.overrides?.host ?? lanHost()
    const lifetime = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, lifetime.signal, AbortSignal.timeout(15_000)])
    const store = this.store()
    let relay: Parameters<typeof createDeviceController>[0]['relay']
    let relayError = false
    if (settings.relay) {
      try {
        const token = await store.load(settings.relay.slot, signal)
        if (!token) throw new Error('Relay credential unavailable')
        const hash = createHash('sha256').update(settings.relay.url).digest('hex')
        relay = { dbPath: join(this.options.directory, `iroh-${hash}.sqlite`),
          admin: relayAdmin(settings.relay.url, Buffer.from(token).toString()) }
      } catch {
        if (requireRelay) throw new Error('New relay credential unavailable')
        relayError = true
      }
    }
    signal.throwIfAborted()
    if (!settings.enabled) {
      if (relay) {
        this.suspended = createDeviceController({ mainId: settings.id, addresses: () => [], relay })
        this.suspended.attach(this.cluster!, true)
      } else this.failed = true
      return
    }
    const secretKey = await loadEndpointKey(store, settings.slot, !settings.id, signal)
    const host = this.options.overrides?.host
    const bind = (port: number) => openDeviceEndpoint({ secretKey, accept: true, host, port, relayUrl: relay && settings.relay?.url, signal })
    // The N-API handle can retain its UDP port after close until the wrapper
    // is collected. Re-enable immediately without relying on GC. Only the
    // address hint changes; discovery and the pinned identity remain valid.
    const ep = await bind(settings.port).catch(error => {
      if (!settings.port || !/address already in use|os error (?:48|98|10048)\b/i.test(String(error))) throw error
      return bind(0)
    })
    let gateway: GatewayServer | undefined, controller: DeviceController | undefined, stopDiscovery: (() => void) | undefined
    try {
      const mainId = ep.id().toString()
      if (settings.id && mainId !== settings.id) throw new Error('Main endpoint identity changed')
      const addr = ep.boundSockets().find(a => /^\d+\./.test(a))
      if (!addr) throw new Error('Missing Main UDP listener')
      const next = { ...settings, id: mainId, port: Number(addr.split(':')[1]) }
      await mkdir(this.options.directory, { recursive: true })
      controller = createDeviceController({ mainId, addresses: () => localAddresses(ep), relay })
      gateway = serveGateway(this.options.app, { host: '127.0.0.1', port: 0, sharedWebSockets: true, clientAddresses: this.options.addresses })
      await gateway.ready
      this.listeners.add(gateway.addr.port)
      stopDiscovery = startDiscovery(ep)
      signal.throwIfAborted()
      await this.save(next)
      // Shutdown may have begun during the atomic file write. Never attach a
      // new controller, submit a roster or publish a listener after cancellation.
      this.lifetime.signal.throwIfAborted()
      const active: Runtime = { endpoint: ep, gateway, lifetime, controller, stopDiscovery, host: this.attemptedHost, relayBound: !!relay, relayError }
      controller.attach(this.cluster!)
      this.runtime = active
      this.failed = false
      if (relay) this.sync(active)
      void this.accept(active).catch(() => {
        if (this.runtime === active) void this.serial(async () => {
          if (this.runtime === active) { this.failed = true; await this.stop() }
        }).catch(() => {})
      })
    } catch (error) {
      lifetime.abort()
      stopDiscovery?.()
      if (gateway) this.listeners.delete(gateway.addr.port)
      await Promise.allSettled([controller?.close(), gateway?.shutdown(), ep.close()])
      throw error
    }
  }

  private async accept(active: Runtime) {
    const ep = active.endpoint
    while (!active.lifetime.signal.aborted) {
      const incoming = await ep.acceptNext()
      if (!incoming) break
      if (this.runtime !== active || this.pending >= 32) { await incoming.refuse(); continue }
      this.pending++
      void (async () => {
        const conn = await (await incoming.accept()).connect()
        try {
          if (this.runtime !== active || this.stopped) throw new Error('Device network stopped')
          if (Buffer.from(conn.alpn()).equals(SHADOW_ALPN)) {
            await receivePresentation(conn, active.controller, request => this.options.app.fetch(request), active.lifetime.signal)
            // Wait for the result to reach the peer before closing the handshake connection.
            const expire = setTimeout(() => conn.close(0n, new Uint8Array()), 5000).unref()
            try { await conn.closed() } finally { clearTimeout(expire) }
          } else if (Buffer.from(conn.alpn()).equals(DATA_ALPN)) {
            const peerId = conn.remoteId().toString()
            const node = this.cluster!.registry.getApprovedNodes().find(node => node.irohEndpointId === peerId)
            if (!node || this.peers.size >= 32) throw new Error('Endpoint not approved')
            active.controller.trackApproved(conn, node.nodeId)
            this.peers.set(conn, node.nodeId)
            try { await serveApproved(conn, () => this.bridgeSocket(active, conn)) }
            finally { this.peers.delete(conn) }
          }
        } finally { conn.close(0n, new Uint8Array()) }
      })().catch(() => { /* Peer cancellation or refusal must not stop the accept loop. */ }).finally(() => { this.pending-- })
    }
    if (this.runtime === active) throw new Error('Iroh listener ended')
  }

  private async bridgeSocket(active: Runtime, connection: Connection) {
    if (!this.peers.has(connection) || this.runtime !== active || this.stopped) throw new Error('Closed device connection')
    const socket = createConnection({ host: '127.0.0.1', port: active.gateway.addr.port, allowHalfOpen: true })
    try {
      await once(socket, 'connect', { signal: active.lifetime.signal })
      if (!socket.localPort || this.runtime !== active || !this.peers.has(connection)) throw new Error('Closed device connection')
      const key = socket.localPort
      const record = { socket, connection }
      this.sockets.set(key, record)
      socket.once('close', () => { if (this.sockets.get(key) === record) this.sockets.delete(key) })
      return socket
    } catch (error) { socket.destroy(); throw error }
  }

  private async stop() {
    if (this.suspended) { await this.suspended.close(); this.suspended = undefined }
    const active = this.runtime
    if (!active) return
    this.runtime = undefined
    active.lifetime.abort()
    this.options.invalidate()
    active.stopDiscovery()
    const port = active.gateway.addr.port
    for (const { socket } of this.sockets.values()) socket.destroy()
    this.sockets.clear()
    this.peers.clear()
    try { await Promise.all([active.controller.close(), active.endpoint.close(), active.gateway.shutdown()]) }
    finally { this.listeners.delete(port) }
  }

  // Verify both the control API and a real temporary relay admission while the
  // current endpoint remains available. This never replaces an existing roster.
  private async probe(url: string, token: string) {
    const admin = relayAdmin(url, token)
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(12_000)])
    await admin.check(signal)
    const ticket = randomBytes(32).toString('base64url')
    const { SecretKey } = await import('@number0/iroh')
    const key = SecretKey.generate()
    await admin.reserve(ticket, Date.now() + 60_000, signal)
    let ep: Endpoint | undefined
    try {
      await redeemRelayTicket(url, ticket, key, signal)
      ep = await openDeviceEndpoint({ accept: false, secretKey: key.toBytes(), relayUrl: url, signal })
      const cancelled = Promise.withResolvers<never>()
      const stop = () => cancelled.reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
      try {
        signal.throwIfAborted()
        await Promise.race([ep.online(), cancelled.promise])
        if (!ep.homeRelayStatus().some(s => s.isConnected && new URL(s.url).origin === url)) throw new Error('Relay not connected')
      } finally { signal.removeEventListener('abort', stop) }
    } finally {
      await Promise.all([ep?.close(), admin.cancel(hashTicket(ticket), this.lifetime.signal)])
    }
  }

  private async configure(input: unknown) {
    if (this.stopped || !this.cluster || this.invalid) throw new Error('Private device settings unavailable')
    const previous = this.settings
    const { enabled, url, token } = update(input, previous)
    if (!enabled && !previous) return
    if (previous && !token && previous.enabled === enabled && previous.relay?.url === url && !this.failed &&
        ((!enabled && !this.runtime) || (enabled && this.runtime && !this.runtime.relayError))) return
    const slot = previous?.slot ?? id('main')
    let relay = previous?.relay
    if (url && token) {
      await this.probe(url, token)
      const secretSlot = id('admin')
      await this.store().save(secretSlot, Buffer.from(token), AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(12_000)]))
      relay = { slot: secretSlot, url }
    } else if (!url) relay = undefined
    const next: Settings = { version: 1, enabled, slot, id: previous?.id ?? '', port: previous?.port ?? 0, ...(relay && { relay }) }
    if (previous?.relay && previous.relay.url !== url) {
      const controller = this.runtime?.controller ?? this.suspended
      if (!controller || this.runtime?.relayError) throw new Error('Restore relay connectivity first')
      await controller.retireRelay()
    }
    try {
      await this.activate(next, !!token)
    } catch (error) {
      this.failed = true
      if (previous && !this.stopped && (enabled || this.settings?.enabled)) {
        await this.activate(previous).catch(() => { this.failed = true })
      }
      throw error
    }
    // Activation saves the new controller's identity BEFORE delivering any
    // roster. A timed-out sync may already have committed remotely. Never
    // abandon this journal by rolling back after delivery has begun: report
    // relayState=error and let the same controller reconcile on retry/restart.
    if (enabled && token) await this.runtime?.checking
  }

  target(): IrohTarget | undefined {
    const active = this.runtime
    if (!active) return
    const relayUrl = this.settings?.relay?.url
    return { kind: 'iroh', endpointId: active.endpoint.id().toString(), addresses: localAddresses(active.endpoint),
      // An outage is not a configuration change: never erase an offline Child's only route back.
      ...(relayUrl && { relayUrl }) }
  }

  state() {
    const active = this.runtime
    const peers: Record<string, {path: string; rttMs?: number}> = Object.create(null)
    for (const [conn, nodeId] of this.peers) {
      const path = conn.paths().find(p => p.isSelected)
      peers[nodeId] = { path: path?.isIp ? 'direct' : path?.isRelay ? 'relay' : 'connecting', rttMs: path?.rttMs }
    }
    const relay = this.settings?.relay
    const online = active?.endpoint.homeRelayStatus().some(s => s.isConnected)
    const failed = active?.relayError || ['conflict', 'retrying'].includes(active?.controller.status ?? '')
    const state = this.stopped ? 'disabled' : this.starting ? 'starting' : active ? 'listening'
      : this.invalid || this.failed ? 'error' : 'disabled'
    return { enabled: !!this.settings?.enabled, state,
      endpointId: this.settings?.id, addresses: this.target()?.addresses ?? [], relayUrl: relay?.url, peers,
      relayState: !active || !relay ? 'disabled' : failed ? 'error' : online ? 'online' : 'connecting',
      ...(this.invalid || this.failed ? { error: 'iroh_network_unavailable' } : {}) }
  }

  plugin(): GatewayPlugin {
    const path = '/nodes/v1/iroh'
    return app => {
      app.get(path, async c => {
        c.header('Cache-Control', 'no-store')
        if (!this.options.viewer(c.req.raw) && !await this.options.owner(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
        return c.json(this.state())
      })
      app.get(`${path}/target`, c => {
        c.header('Cache-Control', 'no-store')
        if (!this.options.viewer(c.req.raw) || !this.isIroh(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
        const target = this.target()
        return target ? c.json(target) : c.json({ error: 'iroh_disabled' }, 409)
      })
      app.put(path, bodyLimit({ maxSize: 2048, onError: c => c.json({ error: 'body_too_large' }, 413) }), async c => {
        c.header('Cache-Control', 'no-store')
        if (!await this.options.owner(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
        if (this.starting && !this.stopped) {
          c.header('Retry-After', '1')
          return c.json({ error: 'iroh_starting' }, 409)
        }
        if (c.req.header('content-type')?.split(';')[0] !== 'application/json') return c.json({ error: 'json_required' }, 415)
        try {
          const input: unknown = await c.req.json()
          await this.serial(() => this.configure(input))
          return c.json(this.state())
        } catch (error) {
          if (error instanceof TypeError || error instanceof SyntaxError) return c.json({ error: 'invalid_iroh_configuration' }, 400)
          return c.json({ error: 'iroh_network_unavailable' }, 503)
        }
      })
    }
  }

  async shutdown() {
    this.stopped = true
    this.lifetime.abort()
    clearInterval(this.timer)
    await this.serial(() => this.stop())
  }
}
