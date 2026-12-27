import { DIRECT_DEVICE_UI_ROUTES, directDeviceUiPath } from '../../cluster/direct-device-ui.ts'
import { REALTIME_SOCKET_PATH } from '../../realtime/socket-ticket.ts'
import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { bodyLimit } from 'hono/body-limit'
import {
  MAIN_CLUSTER_LAUNCH_CREDENTIAL_EXEMPTIONS,
  type MainCluster,
} from '../../cluster/main-cluster.ts'
import {
  type GatewayClientAddressRegistry,
  type GatewayServer,
  registerGatewayRoutes,
  serveGateway,
} from '../../gateway/server.ts'
import type { GatewayPlugin } from '../../gateway/types.ts'
import { isNotFoundError } from '../../utils/runtime.ts'

export interface DeviceNetworkConfig {
  readonly version: 1
  readonly enabled: boolean
  readonly host: string
  readonly port: number
  readonly allowInsecureLocalTransport: boolean
  readonly enableLoopbackListener?: boolean
}

export interface DeviceNetworkAddress {
  readonly name: string
  readonly address: string
}

export interface DeviceNetworkState extends DeviceNetworkConfig {
  readonly state: 'disabled' | 'listening' | 'error'
  readonly endpoint: string | null
  readonly error: string | null
  readonly addresses: readonly DeviceNetworkAddress[]
  readonly loopbackEndpoint?: string
  readonly sharedEndpoint?: string
}

interface DeviceNetworkOptions {
  readonly irohOnly?: boolean
  readonly sharedGateway?: Hono
  readonly sharedPort?: number
  readonly authorizeViewer?: (request: Request) => boolean
  readonly hasViewerCredential?: (request: Request) => boolean
  readonly invalidateUi?: () => void
  readonly configPath: string
  readonly cluster: MainCluster
  readonly clientAddresses: GatewayClientAddressRegistry
  readonly authorize: (request: Request) => boolean | Promise<boolean>
  readonly addresses?: () => readonly DeviceNetworkAddress[]
}

const LOOPBACK_DEVICE_HOST = '127.0.0.1'

const DEFAULT_CONFIG: DeviceNetworkConfig = {
  version: 1, enabled: false, host: '127.0.0.1', port: 3124,
  allowInsecureLocalTransport: false,
}
const DEVICE_ROUTES = new Set(
  [...MAIN_CLUSTER_LAUNCH_CREDENTIAL_EXEMPTIONS, ...DIRECT_DEVICE_UI_ROUTES].map(({ method, path }) => `${method} ${path}`),
)

export function isPrivateDeviceAddress(address: string): boolean {
  if (!isIPv4(address)) return false
  const [a, b] = address.split('.').map(Number)
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127)
}

export function deviceNetworkAddresses(): DeviceNetworkAddress[] {
  const addresses: DeviceNetworkAddress[] = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal || !isPrivateDeviceAddress(entry.address) || seen.has(entry.address)) continue
      seen.add(entry.address)
      addresses.push({ name, address: entry.address })
    }
  }
  return [...addresses, { name: 'This device only', address: '127.0.0.1' }]
}

export function parseDeviceNetworkConfig(value: unknown): DeviceNetworkConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Device network settings must be an object')
  }
  const input = value as Record<string, unknown>
  if (
    Object.keys(input).some(key => !['version', 'enabled', 'host', 'port', 'allowInsecureLocalTransport', 'enableLoopbackListener'].includes(key))
    || input.version !== 1
    || (input.enableLoopbackListener !== undefined && typeof input.enableLoopbackListener !== 'boolean')
    || typeof input.enabled !== 'boolean' || typeof input.host !== 'string'
    || !isPrivateDeviceAddress(input.host)
    || !Number.isSafeInteger(input.port) || (input.port as number) < 1024 || (input.port as number) > 65535
    || typeof input.allowInsecureLocalTransport !== 'boolean'
    || (input.enabled && !input.allowInsecureLocalTransport)
  ) {
    throw new TypeError('Select a private IPv4 address, a port from 1024 to 65535, and acknowledge unencrypted trusted-network access')
  }
  return {
    version: 1, enabled: input.enabled, host: input.host, port: input.port as number,
    allowInsecureLocalTransport: input.allowInsecureLocalTransport,
    ...(input.enableLoopbackListener === true ? { enableLoopbackListener: true } : {}),
  }
}

export class MainDeviceNetwork {
  private config: DeviceNetworkConfig = DEFAULT_CONFIG
  private server: GatewayServer | undefined
  private loopbackServer: GatewayServer | undefined
  private primaryShared = false
  private loopbackShared = false
  private error: string | null = null
  private operation: Promise<unknown> = Promise.resolve()
  private closing = false

  constructor(private readonly options: DeviceNetworkOptions) {}

  get sharedPort(): number | undefined { return this.options.sharedPort }
  get enabled(): boolean { return !this.closing && this.config.enabled && !this.error && (!!this.server || this.primaryShared) }

  async init(): Promise<void> {
    // The old listener configuration belongs to the old binary. Never open a
    // transient TCP listener while the new endpoint or key store is starting.
    if (this.options.irohOnly) return
    try {
      let contents: string
      try { contents = await readFile(this.options.configPath, 'utf8') }
      catch (error) {
        if (isNotFoundError(error)) return
        throw error
      }
      this.config = parseDeviceNetworkConfig(JSON.parse(contents))
      if (this.config.enabled) await this.startListener()
    } catch (error) {
      this.recordFailure(error)
    }
  }

  getState(): DeviceNetworkState {
    return {
      ...this.config,
      state: this.error ? 'error' : this.enabled ? 'listening' : 'disabled',
      endpoint: this.enabled ? `http://${this.config.host}:${this.config.port}` : null,
      error: this.error,
      ...(this.enabled && (this.loopbackServer || this.loopbackShared) ? { loopbackEndpoint: `http://${LOOPBACK_DEVICE_HOST}:${this.config.port}` } : {}),
      ...(this.enabled && this.sharedPort ? { sharedEndpoint: `http://${LOOPBACK_DEVICE_HOST}:${this.sharedPort}` } : {}),
      addresses: (this.options.addresses ?? deviceNetworkAddresses)(),
    }
  }

  configure(value: unknown): Promise<DeviceNetworkState> {
    return this.serialize(async () => {
      if (this.closing) throw new Error('Main is shutting down')
      if (this.options.irohOnly) throw new TypeError('This installation uses only Iroh for device access')
      const config = parseDeviceNetworkConfig(value)
      if (config.enabled) this.requireAddress(config.host)
      await this.save(config)
      if (config.enabled && this.enabled && config.host === this.config.host && config.port === this.config.port) {
        this.config = config
        await this.syncLoopbackListener()
        return this.getState()
      }
      await this.stopListener()
      this.config = config
      this.error = null
      if (config.enabled) {
        try { await this.startListener() }
        catch (error) { this.recordFailure(error) }
      }
      return this.getState()
    })
  }

  plugin(): GatewayPlugin {
    return app => {
      app.use('/nodes/v1/network', async (context, next) => {
        context.header('Cache-Control', 'no-store')
        if (!await this.options.authorize(context.req.raw)) {
          return context.json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' })
        }
        await next()
      })
      app.get('/nodes/v1/network', context => context.json(this.getState()))
      app.put('/nodes/v1/network', bodyLimit({
        maxSize: 2048,
        onError: context => context.json({ error: 'body_too_large' }, 413),
      }), async context => {
        if (this.options.irohOnly) return context.json({ error: 'iroh_only' }, 409)
        if (context.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return context.json({ error: 'content_type_required' }, 415)
        }
        let config: DeviceNetworkConfig
        try { config = parseDeviceNetworkConfig(await context.req.json()) }
        catch (error) {
          return context.json({ error: 'invalid_network_settings', message: error instanceof Error ? error.message : 'Invalid settings' }, 400)
        }
        try {
          const state = await this.configure(config)
          if (state.state === 'error') return context.json({ error: 'device_listener_failed', message: state.error, network: state }, 503)
          return context.json(state)
        } catch (error) {
          if (error instanceof TypeError) return context.json({ error: 'invalid_network_settings', message: error.message }, 400)
          console.error('[device-network] Settings could not be applied', error)
          return context.json({ error: 'device_network_update_failed', message: 'Device network settings could not be saved or applied. Retry and check Main diagnostics.' }, 500)
        }
      })
    }
  }

  shutdown(): Promise<void> {
    this.closing = true
    return this.serialize(() => this.stopListener())
  }

  private requireAddress(host: string): void {
    if (!(this.options.addresses ?? deviceNetworkAddresses)().some(entry => entry.address === host)) {
      throw new TypeError('The selected network address is unavailable. Select an address currently assigned to this device.')
    }
  }

  private async startListener(): Promise<void> {
    const { host, port } = this.config
    this.requireAddress(host)
    if (this.isShared(host, port)) { this.primaryShared = true; return }
    const primary = await this.bindListener(host, port)
    this.server = primary
    void primary.finished.catch(error => {
      if (this.server === primary) this.recordFailure(error)
    })

    await this.syncLoopbackListener()
  }

  private isShared(host: string, port: number): boolean {
    return !!this.options.sharedGateway && host === LOOPBACK_DEVICE_HOST && port === this.sharedPort
  }

  private async syncLoopbackListener(): Promise<void> {
    const { host, port, enableLoopbackListener } = this.config
    if (!enableLoopbackListener || host === LOOPBACK_DEVICE_HOST) {
      this.loopbackShared = false
      const existing = this.loopbackServer
      this.loopbackServer = undefined
      await existing?.shutdown()
      return
    }
    if (this.isShared(LOOPBACK_DEVICE_HOST, port)) { this.loopbackShared = true; return }
    if (this.loopbackServer) return
    // A tunnel-side bind failure must not disconnect or hide the primary LAN listener.
    try {
      const loopback = await this.bindListener(LOOPBACK_DEVICE_HOST, port)
      this.loopbackServer = loopback
      void loopback.finished.catch(error => {
        if (this.loopbackServer !== loopback) return
        this.reportLoopbackFailure(port, error)
        this.loopbackServer = undefined
        void loopback.shutdown().catch(cleanupError => this.reportLoopbackFailure(port, cleanupError))
      })
    } catch (error) {
      this.reportLoopbackFailure(port, error)
    }
  }

  isDedicatedSocket(host: string | undefined, port: number | undefined): boolean {
    const address = host?.replace(/^::ffff:/, '')
    return [this.server, this.loopbackServer].some(listener => listener && listener.addr.hostname === address && listener.addr.port === port)
  }

  guardDedicatedRequest = (request: Request, encrypted = false): Response | undefined => {
    const path = new URL(request.url).pathname
    if (DEVICE_ROUTES.has(`${request.method} ${path}`)) {
      return request.headers.has('Origin') ? Response.json({ error: 'browser_access_not_allowed' }, { status: 403 }) : undefined
    }
    if (this.options.sharedGateway && (encrypted || this.enabled)) {
      if (this.options.authorizeViewer?.(request)) return
      if (this.options.hasViewerCredential?.(request) && directDeviceUiPath(path, request.method)) {
        return Response.json({ error: 'unauthorized' }, { status: 401,
          headers: { 'X-Shadow-Device-Session': 'invalid', 'Cache-Control': 'no-store' } })
      }
      if (request.method === 'OPTIONS' && directDeviceUiPath(path, request.headers.get('Access-Control-Request-Method') ?? 'GET')) return
      if (path === REALTIME_SOCKET_PATH && request.method === 'GET' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
        && request.headers.get('Sec-WebSocket-Protocol')?.split(',').some(protocol => /^ticket\.[a-f0-9-]{36}$/.test(protocol.trim()))) return
      if (['GET', 'HEAD'].includes(request.method) && /^\/api\/html-preview\/[\w-]{43}\//.test(path)) return
    }
    return Response.json({ error: 'not_found' }, { status: 404 })
  }

  private async bindListener(host: string, port: number): Promise<GatewayServer> {
    const shared = this.options.sharedGateway
    const app = shared ?? new Hono()
    if (!shared) registerGatewayRoutes(app, [...this.options.cluster.plugins], {
      clientAddresses: this.options.clientAddresses,
      launchCredentialExemptions: MAIN_CLUSTER_LAUNCH_CREDENTIAL_EXEMPTIONS,
    })
    const server = serveGateway(app, { host, port, clientAddresses: this.options.clientAddresses,
      sharedWebSockets: !!shared, requestGuard: this.guardDedicatedRequest })
    try { await server.ready }
    catch (error) {
      await server.shutdown()
      throw error
    }
    return server
  }

  private async stopListener(): Promise<void> {
    const { server, loopbackServer } = this
    const hadIngress = !!server || !!loopbackServer || this.primaryShared || this.loopbackShared
    this.server = undefined
    this.loopbackServer = undefined
    this.primaryShared = false
    this.loopbackShared = false
    this.options.invalidateUi?.()
    await Promise.all([server?.shutdown(), loopbackServer?.shutdown(),
      hadIngress ? this.options.cluster.disconnectNodeConnections('Device network configuration changed', 'legacy') : undefined])
  }

  private reportLoopbackFailure(port: number, error: unknown): void {
    console.error(`[device-network] Optional loopback listener at ${LOOPBACK_DEVICE_HOST}:${port} unavailable; primary listener is unchanged`, error)
  }

  private recordFailure(error: unknown): void {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    this.error = code === 'EADDRINUSE' ? 'The device port is already in use. Choose a different port.'
      : code === 'EADDRNOTAVAIL' || error instanceof TypeError ? 'The saved network address is unavailable. Select a current address and retry.'
      : code === 'EACCES' ? 'Main cannot listen on this address or port. Check system permissions.'
      : 'Device network could not start. Check Main diagnostics and retry the network settings.'
    console.error('[device-network] Listener unavailable', error)
  }

  private async save(config: DeviceNetworkConfig): Promise<void> {
    const directory = dirname(this.options.configPath)
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, `.${randomUUID()}.tmp`)
    try {
      const file = await open(temporary, 'wx', 0o600)
      try {
        await file.writeFile(`${JSON.stringify(config)}\n`, 'utf8')
        await file.sync()
      } finally { await file.close() }
      await rename(temporary, this.options.configPath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation)
    this.operation = result.then(() => undefined, () => undefined)
    return result
  }
}
