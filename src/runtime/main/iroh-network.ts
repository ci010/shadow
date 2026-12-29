import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import type { Connection, Endpoint, RelayStatus, WatchHandle } from '@number0/iroh'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { MainCluster } from '../../cluster/main-cluster.ts'
import { cutoverFile, type MainCutover } from '../../cluster/iroh-cutover.ts'
import type { IrohPairing } from '../../cluster/pairing-api.ts'
import type { ProtectedDeviceKeyStore } from '../../cluster/device-credentials.ts'
import { createPlatformDeviceKeyStore } from '../../cluster/protected-device-key-stores.ts'
import { serveGateway, type GatewayClientAddressRegistry, type GatewayServer } from '../../gateway/server.ts'
import type { GatewayPlugin } from '../../gateway/types.ts'
import { hashTicket, redeemRelayTicket, relayAdmin, relayOrigin, type IrohTarget } from '../../network/iroh/admission.ts'
import { createDeviceController, type DeviceController } from '../../network/iroh/controller.ts'
import { startDiscovery } from '../../network/iroh/discovery.ts'
import {
  configuredRelay, DATA_ALPN, PHONE_ALPN, insertPrivateRelay, lanHost, loadEndpointKey, localAddresses,
  openDeviceEndpoint, refreshPrivateRelay, removePrivateRelay, SHADOW_ALPN,
} from '../../network/iroh/endpoint.ts'
import { receivePresentation } from '../../network/iroh/enrollment.ts'
import { checkRelayDns } from '../../network/iroh/relay-dns.ts'
import { announceListener, listenerMarker, notifyTargetChange } from '../../network/iroh/restart.ts'
import { serveApproved } from '../../network/iroh/transport.ts'
import type { MainRuntimeOptions } from './contracts.ts'

interface Settings {
  version: 1
  enabled: boolean
  slot: string
  id: string
  port: number
  relay?: { url: string; slot: string; pending?: true }
}
interface Options {
  phones?: Pick<import('./mobile-network.ts').MainMobileNetwork, 'servePhone' | 'phonePeers'>
  app: Hono
  directory: string
  addresses: GatewayClientAddressRegistry
  owner: (req: Request) => Promise<boolean>
  viewer: (req: Request) => boolean
  invalidate: () => void
  guard: (req: Request) => Response | undefined
  overrides?: MainRuntimeOptions['iroh']
  cutover?: MainCutover | null
}
interface Runtime {
  endpoint: Endpoint
  controller: DeviceController
  lifetime: AbortController
  gateway: GatewayServer
  stopDiscovery: () => void
  host?: string
  relayBound: boolean
  lanBound: boolean
  checking?: Promise<void>
  rosterConfirmed?: boolean
  relayRetry?: { due: number; delay: number }
  outage?: { due: number; delay: number; attempted: boolean }
  homeWatch?: WatchHandle
  dnsFaultUntil?: number
  dnsCheckAfter?: number
  relayObserved?: { code: string; at: number }
  // Established streams keep their original UDP endpoint until they finish.
  serving: Map<Endpoint, number>
  detachRetryAt?: number
  linkLost?: boolean
  changing?: boolean
  changeRetry?: { due: number; delay: number }
}

// Home registration is not roster sync, and neither describes a phone's
// selected path. Only fixed reason codes may leave the native status object.
function homeStatus(ep: Endpoint, url: string) {
  return ep.homeRelayStatus().find(s => URL.parse(s.url)?.origin === url) ?? null
}

function dialFailure(error?: string) {
  if (!error) return undefined
  if (/dns|resolv|lookup/i.test(error)) return 'dns'
  if (/tls|certificate|issuer/i.test(error)) return 'tls'
  if (/timed? ?out|deadline/i.test(error)) return 'timeout'
  if (/reset|closed|broken pipe|eof/i.test(error)) return 'closed'
  if (/unreachable|no route|refused/i.test(error)) return 'unreachable'
  return 'other'
}

async function awaitHome(ep: Endpoint, url: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const stop = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    await Promise.race([ep.online(), cancelled.promise])
    signal.throwIfAborted()
    if (!homeStatus(ep, url)?.isConnected) throw new Error('Relay not connected')
  } finally { signal.removeEventListener('abort', stop) }
}

function relayConnection(active: Runtime | undefined, relay: Settings['relay'],
  status = active?.relayBound && relay ? homeStatus(active.endpoint, relay.url) : undefined) {
  if (!relay || !active) return 'disabled'
  if (!active.relayBound || configuredRelay(active.endpoint) !== relay.url) return 'unbound'
  if (!status) return 'unselected'
  if (status.isConnected) return 'online'
  if (status.isProtocolIncompatible) return 'incompatible'
  if (status.authDeniedReason != null) return 'denied'
  return status.lastError ? 'disconnected' : 'connecting'
}

// Only classify errors from opening the UDP endpoint, never from loading a
// credential, validating the identity, writing settings or opening the journal.
function transientBind(error: unknown) {
  const message = `${(error as NodeJS.ErrnoException)?.code} ${error}`
  if (/\b(?:EADDRNOTAVAIL|EADDRINUSE|ENETDOWN|ENETUNREACH)\b/i.test(message) ||
    /address already in use|cannot assign requested address|network is down|network is unreachable|No private IPv4 interface available for Iroh/i.test(message)) return true
  // Native Iroh can report only a localized OS message and a numeric errno.
  const errno = Number(/os error (\d+)\b/i.exec(message)?.[1])
  const codes = { darwin: [48, 49, 50, 51], linux: [98, 99, 100, 101], win32: [10048, 10049, 10050, 10051] }
  return codes[process.platform as keyof typeof codes]?.includes(errno) ?? false
}

type Relay = Parameters<typeof createDeviceController>[0]['relay']
const slotPattern = /^iroh-(main|admin)-[a-f0-9-]{36}$/
const id = (name: 'main' | 'admin') => `iroh-${name}-${randomUUID()}`
export function parseIrohNetworkSettings(config: Settings) {
  if (!config || config.version !== 1 || typeof config.enabled !== 'boolean' ||
    typeof config.id !== 'string' || !/^[0-9a-f]{64}$/.test(config.id) || !slotPattern.test(config.slot) ||
    !config.slot.startsWith('iroh-main-') || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
    Object.keys(config).some(k => !['version','enabled','slot','id','port','relay'].includes(k))) throw new Error('Invalid private device settings')
  if (config.relay !== undefined && (!config.relay || !slotPattern.test(config.relay.slot) ||
    !config.relay.slot.startsWith('iroh-admin-') || Object.keys(config.relay).length !== (config.relay.pending === true ? 3 : 2) ||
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
  private recovery?: { due: number; secretKey: Uint8Array }
  private recovering?: AbortController
  private backoff = 5000
  private stableAt = 0

  constructor(private readonly options: Options) {
    this.file = join(options.directory, options.cutover === undefined ? 'iroh-network.v1.json' : cutoverFile)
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
    rejected: hash => (this.runtime?.controller ?? this.suspended)?.pairing.rejected(hash),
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
    parseIrohNetworkSettings(settings)
    await mkdir(this.options.directory, { recursive: true })
    const tmp = `${this.file}.${randomUUID()}.tmp`
    try {
      const file = await open(tmp, 'wx', 0o600)
      const record = this.options.cutover ? { ...this.options.cutover, network: settings } : settings
      try { await file.writeFile(JSON.stringify(record)); await file.sync() } finally { await file.close() }
      await rename(tmp, this.file)
      this.settings = settings
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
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
        const cutover = this.options.cutover
        this.settings = parseIrohNetworkSettings(cutover === undefined
          ? JSON.parse(await readFile(this.file, { encoding: 'utf8', signal })) : cutover?.network)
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
    if (this.stopped || this.refreshing || this.recovering || !this.settings?.enabled || this.invalid) return
    if (active?.relayBound && Date.now() - this.lastSync > 120_000 && !active.checking) this.sync(active)
    const settings = this.settings
    const recovery = this.recovery
    if (!active && (!recovery || Date.now() < recovery.due)) return
    const host = this.options.overrides?.host ?? lanHost()
    if (active?.relayBound && settings.relay && !active.checking) {
      void this.serial(() => this.maintainRelay(active)).catch(() => { /* Retry with the same pinned relay. */ })
    } else if (active && !active.relayBound && configuredRelay(active.endpoint)) {
      // A failed rollback must not leave an uncommitted relay attached.
      void this.serial(async () => {
        const url = configuredRelay(active.endpoint)
        if (url && active === this.runtime && !active.relayBound) await removePrivateRelay(active.endpoint, url)
      }).catch(() => { /* Retry next refresh. */ })
    }
    if (!host && (!active || active.lanBound) && !this.suspended) {
      if (active) active.linkLost = true
      return
    }
    if (active && (!active.lanBound || active.host === host)) {
      if (host !== active.host) {
        active.host = host
        active.linkLost = true
        active.changeRetry = undefined
      }
      if (!active.linkLost || active.changing || Date.now() < (active.changeRetry?.due ?? 0)) return
      active.changing = true
      active.linkLost = false
      // Keep the old responder until the native endpoint has refreshed its addresses.
      void active.endpoint.networkChange().then(() => {
        if (this.stopped || this.runtime !== active || active.linkLost) return
        active.stopDiscovery()
        active.stopDiscovery = startDiscovery(active.endpoint)
        active.changeRetry = undefined
      }).catch(() => {
        if (this.stopped || this.runtime !== active || active.linkLost) return
        const delay = Math.min((active.changeRetry?.delay ?? 2500) * 2, 60_000)
        active.changeRetry = { due: Date.now() + delay, delay }
        active.linkLost = true
      }).finally(() => { active.changing = false })
      return
    }
    this.refreshing = true
    void this.serial(async () => {
      if (this.stopped || settings !== this.settings || active !== this.runtime || recovery !== this.recovery) return
      if (recovery) {
        const attempt = this.recovering = new AbortController()
        try {
          const signal = AbortSignal.any([attempt.signal, this.activationSignal()])
          await this.listen(settings, recovery.secretKey, signal)
        } finally {
          this.recovering = undefined
          // A rejected settings write may leave the old configuration intact.
          if (!attempt.signal.aborted && this.recovery === recovery) this.recovery = undefined
        }
      } else await this.activate(settings)
    }).catch(() => { this.failed = true }).finally(() => { this.refreshing = false })
  }

  // Reuse the validated key while offline, not a new Keychain request on
  // every tick. A short-lived listener must not reset a crash loop's delay.
  private retry(secretKey: Uint8Array) {
    if (this.stopped) return
    const now = Date.now()
    if (this.runtime && now >= this.stableAt) this.backoff = 5000
    this.recovery = { secretKey, due: now + this.backoff }
    this.backoff = Math.min(this.backoff * 2, 60_000)
    this.failed = true
  }

  phoneRosterChanged() {
    // The controller owns retry/backoff, including when a listener is recovering.
    void (this.runtime?.controller ?? this.suspended)?.reconcile().catch(() => {})
  }

  private sync(active: Runtime) {
    this.lastSync = Date.now()
    // Controller status also reflects its independent backoff/retry loop.
    active.checking = active.controller.reconcile().catch(() => {}).finally(() => {
      active.rosterConfirmed = active.controller.rosterReady
      active.checking = undefined
    })
  }

  private async loadRelay(relay: NonNullable<Settings['relay']>, signal: AbortSignal) {
    const token = await this.store().load(relay.slot, signal)
    if (!token) throw new Error('Relay credential unavailable')
    const hash = createHash('sha256').update(relay.url).digest('hex')
    return { dbPath: join(this.options.directory, `iroh-${hash}.sqlite`),
      admin: relayAdmin(relay.url, Buffer.from(token).toString()), advertised: () => !this.settings?.relay?.pending }
  }

  // A native DNS failure can be overwritten by 'connecting' before the next
  // five-second sample. Remember just the classification, never the raw error.
  private watchRelay(active: Runtime, url: string) {
    const ep = active.endpoint
    const previous = active.homeWatch
    active.homeWatch = undefined
    active.dnsFaultUntil = undefined
    void previous?.stop().catch(() => {})
    try {
      // The 2.0.0 N-API implementation calls (null, statuses), whereas its
      // declaration describes (statuses). Accept either, never an error payload.
      active.homeWatch = ep.watchHomeRelay((first: RelayStatus[] | null, second?: RelayStatus[]) => {
        if (this.stopped || this.runtime !== active || ep !== active.endpoint) return
        const statuses = first === null ? second : first
        if (!Array.isArray(statuses)) return
        const status = statuses.find(s => URL.parse(s.url)?.origin === url)
        if (!status) return
        const failure = dialFailure(status.lastError)
        if (status.isConnected || status.isProtocolIncompatible || status.authDeniedReason != null ||
            (failure && failure !== 'dns')) {
          active.dnsFaultUntil = undefined
          return
        }
        if (failure !== 'dns') return
        const now = Date.now()
        const pending = now < (active.dnsFaultUntil ?? 0)
        active.dnsFaultUntil = now + 20_000
        if (pending || this.recovering || active.checking) return
        void this.serial(async () => {
          if (ep === active.endpoint && active.dnsFaultUntil) await this.maintainRelay(active)
        }).catch(() => { /* Periodic sampling remains the fallback. */ })
      })
    } catch { /* Keep sampling if the optional watcher is unavailable. */ }
  }

  // Called on the settings lane, both before first publication and after a
  // restart. Never unpublish a working route because of a transient outage.
  private async maintainRelay(active: Runtime) {
    const settings = this.settings
    if (this.stopped || this.runtime !== active || !active.relayBound || !settings?.relay || active.checking) return
    const { url, slot, pending } = settings.relay
    const retryDetach = active.detachRetryAt && Date.now() >= active.detachRetryAt
    if (retryDetach) active.detachRetryAt = undefined
    for (const ep of active.serving.keys()) {
      if (ep === active.endpoint || ep.isClosed()) continue
      if (retryDetach && configuredRelay(ep)) await this.detachDraining(active, ep, url)
      // Iroh 1.7 can finish a redial even after removeRelay cleared the
      // home status. An established second registration steals inbound
      // traffic for the same ID. Only then force the old streams to redial.
      const stats = ep.stats()
      if (stats['socket:relay_conns_success']?.value > stats['socket:relay_conns_closed']?.value) {
        console.warn('[iroh] retired endpoint registered again; closing duplicate')
        await ep.close()
      }
    }
    if (this.stopped) return
    const status = homeStatus(active.endpoint, url)
    const connection = relayConnection(active, settings.relay, status)
    const roster = active.controller.rosterReady ? 'ready' : active.controller.status
    if (roster === 'ready') active.rosterConfirmed = true
    const failure = connection === 'disconnected' ? dialFailure(status?.lastError) : undefined
    const code = `${connection}/${roster}/${!!pending}/${failure ?? ''}`
    const now = Date.now()
    const previous = active.relayObserved
    if (previous?.code !== code && (!previous || connection === 'online' || now - previous.at >= 15_000)) {
      active.relayObserved = { code, at: now }
      console.info('[iroh] ' + JSON.stringify({ phase: 'relay', connection, roster, published: !pending, failure }))
    }
    // Retry cycles alternate between connecting and disconnected. Do not let
    // either transition reset the deadline; a policy failure is not a stall.
    const stalled = connection === 'connecting' || connection === 'disconnected' || connection === 'unselected'
    // Reconciliation pauses recovery but must not reset a failed attempt's backoff.
    if (!stalled) active.outage = undefined
    if (!stalled || (failure && failure !== 'dns')) active.dnsFaultUntil = undefined
    else if (failure === 'dns') active.dnsFaultUntil = now + 20_000
    if (connection === 'online') {
      active.relayRetry = undefined
      if (pending && active.controller.rosterReady) {
        await this.save({ ...settings, relay: { url, slot } })
        if (!this.stopped) for (const conn of this.peers.keys()) notifyTargetChange(conn)
      }
      return
    }
    if (!active.controller.rosterReady || active.controller.status !== 'idle') return
    if (stalled && !active.changing) {
      const outage = active.outage ??= { due: now + 60_000, delay: 30_000, attempted: false }
      // A fresh Iroh endpoint gets a new native resolver. Only accelerate the
      // first attempt; repeated DNS callbacks must not defeat retry backoff.
      const early = connection !== 'unselected' && now < outage.due && !outage.attempted && now < (active.dnsFaultUntil ?? 0) &&
        now >= (active.dnsCheckAfter ?? 0)
      if (early) {
        active.dnsCheckAfter = now + 15_000
        const attempt = this.recovering = new AbortController()
        const signal = AbortSignal.any([attempt.signal, this.lifetime.signal])
        try {
          const result = await checkRelayDns(url, signal)
          if (signal.aborted) return
          console.info('[iroh] ' + JSON.stringify({ phase: 'relay-dns', result }))
          if (result !== 'verified' || Date.now() >= (active.dnsFaultUntil ?? 0) || active.endpoint.isClosed() ||
              !active.controller.rosterReady || active.controller.status !== 'idle') return
          const latest = homeStatus(active.endpoint, url)
          const current = relayConnection(active, settings.relay, latest)
          if (current !== 'connecting' && !(current === 'disconnected' && dialFailure(latest?.lastError) === 'dns')) return
        } finally { this.recovering = undefined }
      }
      if (early || now >= outage.due) {
        outage.attempted = true
        outage.due = Date.now() + outage.delay
        outage.delay = Math.min(120_000, outage.delay * 2)
        await this.replaceStalledEndpoint(active, settings, url)
        return
      }
    }
    if (connection !== 'denied' && connection !== 'unselected' && connection !== 'unbound') return
    const retry = active.relayRetry ??= { due: now + (connection === 'unselected' ? 5_000 : 0), delay: 10_000 }
    if (now < retry.due) return
    retry.due = now + retry.delay
    retry.delay = Math.min(120_000, retry.delay * 2)
    if (connection === 'denied') this.sync(active)
    else if (connection === 'unbound') await insertPrivateRelay(active.endpoint, url)
    else await refreshPrivateRelay(active.endpoint, url)
  }

  // Keep the gateway, approval controller, journal and live LAN streams. Only
  // replace the native listener after its pinned home is actually connected.
  private async replaceStalledEndpoint(active: Runtime, settings: Settings, url: string) {
    const old = active.endpoint
    const attempt = this.recovering = new AbortController()
    const signal = AbortSignal.any([attempt.signal, this.activationSignal()])
    let next: Endpoint | undefined
    let stopDiscovery: (() => void) | undefined
    try {
      next = await openDeviceEndpoint({ secretKey: old.secretKey().toBytes(), accept: true, port: 0,
        host: active.lanBound ? active.host : this.options.overrides?.host, relayUrl: url, signal })
      if (next.id().toString() !== settings.id) throw new Error('Main endpoint identity changed')
      await awaitHome(next, url, signal)
      const current = relayConnection(active, settings.relay)
      if (current !== 'connecting' && current !== 'disconnected' && current !== 'unselected') return
      if (!active.controller.rosterReady || active.controller.status !== 'idle' || old.isClosed()) return
      const addr = next.boundSockets().find(a => /^\d+\./.test(a))
      if (!addr) throw new Error('Missing Main UDP listener')
      signal.throwIfAborted()
      await this.save({ ...settings, port: Number(addr.split(':')[1]) })
      // Disable/shutdown may race the fsync. The settings lane still belongs
      // to us: restore the original port before releasing it to the writer.
      try {
        signal.throwIfAborted()
        if (!active.controller.rosterReady || !homeStatus(next, url)?.isConnected) throw new Error('Relay no longer ready')
        stopDiscovery = startDiscovery(next)
      } catch (error) {
        await this.save(settings)
        throw error
      }
      active.stopDiscovery()
      active.stopDiscovery = stopDiscovery
      active.endpoint = next
      next = undefined
      stopDiscovery = undefined
      active.outage = active.relayRetry = undefined
      this.watchRelay(active, url)
      this.startAccepting(active)
      for (const conn of this.peers.keys()) notifyTargetChange(conn)
      console.info('[iroh] ' + JSON.stringify({ phase: 'relay-recovery', result: 'replaced' }))
      // Withdraw the old home. Only existing streams keep the old socket
      // alive, and the last one closes it in accept().
      if (active.serving.has(old)) await this.detachDraining(active, old, url)
      else await old.close().catch(() => console.warn('[iroh] retired endpoint close failed'))
    } catch {
      if (!attempt.signal.aborted && !this.stopped) {
        const failure = next && !next.isClosed() ? dialFailure(homeStatus(next, url)?.lastError) : undefined
        console.info('[iroh] ' + JSON.stringify({ phase: 'relay-recovery', result: 'failed',
          failure: failure ?? (signal.aborted ? 'timeout' : 'other') }))
      }
    } finally {
      this.recovering = undefined
      stopDiscovery?.()
      await next?.close()
    }
  }

  private async detachDraining(active: Runtime, ep: Endpoint, url: string) {
    try { await removePrivateRelay(ep, url) }
    catch {
      // A failed detach must not close a healthy direct device session.
      active.detachRetryAt = Date.now() + 30_000
      console.warn('[iroh] retired relay detach deferred')
    }
  }

  private async addRelay(active: Runtime, settings: Settings, relay: NonNullable<Settings['relay']>) {
    const signal = this.activationSignal()
    const staged = active.controller.prepareRelay(await this.loadRelay(relay, signal))
    try {
      signal.throwIfAborted()
      await insertPrivateRelay(active.endpoint, relay.url)
      signal.throwIfAborted()
      // A route published before a temporary key-store failure stays published.
      const alreadyPublished = settings.relay?.url === relay.url && !settings.relay.pending
      if (settings.relay !== relay) {
        await this.save({ ...settings, relay: alreadyPublished ? relay : { ...relay, pending: true } })
      }
    } catch (error) {
      staged.discard()
      await removePrivateRelay(active.endpoint, relay.url)
      throw error
    }
    // Commit on the same controller before the very first roster delivery.
    staged.commit()
    active.relayBound = true
    if (this.stopped) return
    this.watchRelay(active, relay.url)
    this.sync(active)
    await active.checking
    await this.maintainRelay(active)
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
    const signal = this.activationSignal()
    const store = this.store()
    let relay: Relay
    if (settings.relay) {
      try {
        relay = await this.loadRelay(settings.relay, signal)
      } catch {
        if (requireRelay) throw new Error('New relay credential unavailable')
      }
    }
    signal.throwIfAborted()
    if (!settings.enabled) {
      if (relay) {
        this.suspended = createDeviceController({ phonePeers: this.options.phones?.phonePeers, mainId: settings.id, addresses: () => [], relay })
        this.suspended.attach(this.cluster!, true)
      } else this.failed = true
      return
    }
    const secretKey = await loadEndpointKey(store, settings.slot, !settings.id, signal)
    await this.listen(settings, secretKey, signal, relay)
  }

  private activationSignal() {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15_000)])
  }

  private async listen(settings: Settings, secretKey: Uint8Array, signal: AbortSignal, relay?: Relay) {
    // Only a relay controller survives an interrupted listener. Configuration
    // changes close it in activate() before reading any new credentials.
    const existing = this.suspended
    const relayBound = !!relay || !!existing
    const lifetime = new AbortController()
    const host = this.options.overrides?.host
    const attemptedHost = host ?? lanHost()
    // A relay inserted later does not change the socket's fixed LAN bind.
    const lanBound = !relayBound
    const addresses = () => this.runtime ? localAddresses(this.runtime.endpoint) : []
    const bind = (port: number) => openDeviceEndpoint({ secretKey, accept: true, host, port, relayUrl: relayBound ? settings.relay?.url : undefined, signal })
    // The N-API handle can retain its UDP port after close until the wrapper
    // is collected. Re-enable immediately without relying on GC. Only the
    // address hint changes; discovery and the pinned identity remain valid.
    const ep = await bind(settings.port).catch(error => {
      if (!settings.port || !/address already in use|os error (?:48|98|10048)\b/i.test(String(error))) throw error
      return bind(0)
    }).catch(async error => {
      // Never retry a draft configuration or attach an unverified roster.
      if (settings === this.settings && !signal.aborted && transientBind(error)) {
        const { SecretKey } = await import('@number0/iroh')
        signal.throwIfAborted()
        if (SecretKey.fromBytes(secretKey).public().toString() !== settings.id) throw new Error('Main endpoint identity changed')
        if (relay && !existing) {
          this.suspended = createDeviceController({ phonePeers: this.options.phones?.phonePeers, mainId: settings.id, addresses, relay })
          this.suspended.attach(this.cluster!)
        }
        this.retry(secretKey)
      }
      throw error
    })
    let gateway: GatewayServer | undefined, controller: DeviceController | undefined, stopDiscovery: (() => void) | undefined
    try {
      const mainId = ep.id().toString()
      if (settings.id && mainId !== settings.id) throw new Error('Main endpoint identity changed')
      const addr = ep.boundSockets().find(a => /^\d+\./.test(a))
      if (!addr) throw new Error('Missing Main UDP listener')
      const next = { ...settings, id: mainId, port: Number(addr.split(':')[1]) }
      await mkdir(this.options.directory, { recursive: true })
      controller = existing ?? createDeviceController({ phonePeers: this.options.phones?.phonePeers, mainId, addresses, relay })
      gateway = serveGateway(this.options.app, { host: '127.0.0.1', port: 0, sharedWebSockets: true, clientAddresses: this.options.addresses })
      await gateway.ready
      this.listeners.add(gateway.addr.port)
      stopDiscovery = startDiscovery(ep)
      signal.throwIfAborted()
      await this.save(next)
      // Shutdown may have begun during the atomic file write. Never attach a
      // new controller, submit a roster or publish a listener after cancellation.
      this.lifetime.signal.throwIfAborted()
      this.recovering?.signal.throwIfAborted()
      const active: Runtime = { endpoint: ep, gateway, lifetime, controller, stopDiscovery, host: attemptedHost, relayBound, lanBound, serving: new Map() }
      if (!existing) controller.attach(this.cluster!)
      this.suspended = undefined
      this.runtime = active
      this.stableAt = Date.now() + 60_000
      this.failed = false
      if (relayBound && settings.relay) {
        this.watchRelay(active, settings.relay.url)
        this.sync(active)
      }
      this.startAccepting(active)
    } catch (error) {
      lifetime.abort()
      stopDiscovery?.()
      if (gateway) this.listeners.delete(gateway.addr.port)
      await Promise.allSettled([existing ? undefined : controller?.close(), gateway?.shutdown(), ep.close()])
      throw error
    }
  }

  private startAccepting(active: Runtime) {
    const ep = active.endpoint
    void this.accept(active, ep).catch(() => {
      if (this.runtime === active && active.endpoint === ep) void this.serial(async () => {
        if (this.runtime !== active || active.endpoint !== ep || this.stopped) return
        // Keep observing inventory and ticket rejection during a transport outage.
        this.retry(ep.secretKey().toBytes())
        await this.stop(true)
      }).catch(() => {})
    })
  }

  private async accept(active: Runtime, ep: Endpoint) {
    const marker = listenerMarker()
    while (!active.lifetime.signal.aborted) {
      const incoming = await ep.acceptNext()
      if (!incoming) break
      if (this.runtime !== active || ep !== active.endpoint || this.pending >= 32) { await incoming.refuse(); continue }
      this.pending++
      active.serving.set(ep, (active.serving.get(ep) ?? 0) + 1)
      void (async () => {
        const conn = await (await incoming.accept()).connect()
        try {
          if (this.runtime !== active || this.stopped) throw new Error('Device network stopped')
          if (Buffer.from(conn.alpn()).equals(PHONE_ALPN)) {
            await this.options.phones?.servePhone(conn)
          } else if (Buffer.from(conn.alpn()).equals(SHADOW_ALPN)) {
            await receivePresentation(conn, active.controller, request => this.options.app.fetch(request), active.lifetime.signal)
            // Wait for the result to reach the peer before closing the handshake connection.
            const expire = setTimeout(() => conn.close(0n, new Uint8Array()), 5000).unref()
            try { await conn.closed() } finally { clearTimeout(expire) }
          } else if (Buffer.from(conn.alpn()).equals(DATA_ALPN)) {
            const peerId = conn.remoteId().toString()
            const node = this.cluster!.registry.getApprovedNodes().find(node => node.irohEndpointId === peerId)
            if (!node || this.peers.size >= 32) throw new Error('Endpoint not approved')
            active.controller.trackApproved(conn, node.nodeId)
            void announceListener(conn, marker).catch(() => { /* Optional; never required for admission. */ })
            this.peers.set(conn, node.nodeId)
            try { await serveApproved(conn, () => this.bridgeSocket(active, conn)) }
            finally { this.peers.delete(conn) }
          }
        } finally { conn.close(0n, new Uint8Array()) }
      })().catch(() => { /* Peer cancellation or refusal must not stop the accept loop. */ }).finally(() => {
        this.pending--
        const remaining = active.serving.get(ep)! - 1
        if (remaining) active.serving.set(ep, remaining)
        else {
          active.serving.delete(ep)
          if (ep !== active.endpoint && !ep.isClosed() && !active.lifetime.signal.aborted) void ep.close().catch(() => {})
        }
      })
    }
    if (this.runtime === active && ep === active.endpoint) throw new Error('Iroh listener ended')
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

  private async stop(recovering = false) {
    if (!recovering) {
      this.recovery = undefined
      this.backoff = 5000
      if (this.suspended) { await this.suspended.close(); this.suspended = undefined }
    } else if (this.runtime?.relayBound) this.suspended = this.runtime.controller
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
    const endpoints = new Set([active.endpoint, ...active.serving.keys()])
    try { await Promise.all([this.suspended ? undefined : active.controller.close(), active.gateway.shutdown(),
      active.homeWatch?.stop().catch(() => {}), ...Array.from(endpoints, ep => ep.close())]) }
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
      await awaitHome(ep, url, signal)
    } finally {
      await Promise.all([ep?.close(), admin.cancel(hashTicket(ticket), this.lifetime.signal)])
    }
  }

  private async configure(input: unknown) {
    if (this.stopped || !this.cluster || this.invalid) throw new Error('Private device settings unavailable')
    const previous = this.settings
    const { enabled, url, token: supplied } = update(input, previous)
    if (!enabled && !previous) return
    // A retry after a lost settings response is not credential rotation. Only
    // consult the protected store for an explicit resubmission, not on ticks.
    let token = supplied
    if (enabled && previous?.enabled && previous.relay && previous.relay.url === url && this.runtime) {
      if (token && this.runtime.relayBound) {
        const saved = await this.store().load(previous.relay.slot, this.activationSignal())
        if (!saved) throw new Error('Relay credential unavailable')
        if (Buffer.from(saved).equals(Buffer.from(token))) token = undefined
      }
      if (!token && !this.runtime.relayBound) {
        // The listener started as LAN-only while the relay key was unavailable.
        return this.addRelay(this.runtime, previous, previous.relay)
      }
    }
    if (previous && !token && previous.enabled === enabled && previous.relay?.url === url && !this.failed &&
        ((!enabled && !this.runtime) || (enabled && this.runtime && (!url || this.runtime.relayBound)))) {
      if (enabled && this.runtime && url) {
        if (this.runtime.controller.status === 'retrying' && !this.runtime.checking) this.sync(this.runtime)
        await this.runtime.checking
        await this.maintainRelay(this.runtime)
      }
      // Retry a failed withdrawal in place. Never reopen a conflicted journal
      // or reload credentials just because the owner repeats Disable.
      if (!enabled && this.suspended?.status === 'retrying') await this.suspended.reconcile().catch(() => {})
      return
    }
    const slot = previous?.slot ?? id('main')
    let relay = previous?.relay
    if (url && token) {
      await this.probe(url, token)
      const secretSlot = id('admin')
      await this.store().save(secretSlot, Buffer.from(token), AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(12_000)]))
      // A successful probe uses an ephemeral ticket, not this listener's identity.
      // A cold first enable must respect the same publication barrier as hot-add.
      const published = previous?.relay?.url === url && !previous.relay.pending
      relay = { slot: secretSlot, url, ...(!published && { pending: true }) }
      if (enabled && previous?.enabled && this.runtime && !this.runtime.relayBound &&
        (!previous.relay || previous.relay.url === url)) {
        return this.addRelay(this.runtime, previous, relay)
      }
    } else if (!url) relay = undefined
    const next: Settings = { version: 1, enabled, slot, id: previous?.id ?? '', port: previous?.port ?? 0, ...(relay && { relay }) }
    if (previous?.relay && previous.relay.url !== url) {
      const controller = this.runtime?.controller ?? this.suspended
      if (!controller || (this.runtime && !this.runtime.relayBound)) throw new Error('Restore relay connectivity first')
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
    if (enabled && token && this.runtime) {
      const active = this.runtime
      await active.checking
      await this.maintainRelay(active)
    }
  }

  target(): IrohTarget | undefined {
    const active = this.runtime
    if (!active) return
    const relayUrl = this.settings?.relay?.pending ? undefined : this.settings?.relay?.url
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
    const connection = relayConnection(active, relay)
    const controller = active?.controller ?? this.suspended
    const roster = controller?.rosterReady ? 'ready' : controller?.status ?? 'inactive'
    // A routine renewal temporarily clears controller.synced. Do not flash
    // 'connecting' for a healthy, already confirmed listener during that POST.
    const online = !relay?.pending && connection === 'online' &&
      (roster === 'ready' || (roster === 'syncing' && active?.rosterConfirmed))
    const failed = connection === 'unbound' || connection === 'incompatible' || connection === 'denied' || ['conflict', 'retrying'].includes(roster)
    const state = this.stopped ? 'disabled' : this.starting ? 'starting' : active ? 'listening'
      : this.invalid || this.failed ? 'error' : 'disabled'
    return { enabled: !!this.settings?.enabled, state,
      endpointId: this.settings?.id, addresses: this.target()?.addresses ?? [], relayUrl: relay?.url, peers,
      relayState: !relay ? 'disabled' : failed ? 'error' : !active ? 'disabled' : online ? 'online' : 'connecting',
      ...(relay && { relayConnection: connection, relayRoster: roster, relayPublished: !relay.pending }),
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
          // A native bind cannot be interrupted. Do not publish its result
          // while an owner write waits for that operation to drain.
          this.recovering?.abort()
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
