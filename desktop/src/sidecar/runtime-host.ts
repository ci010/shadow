import { randomBytes } from 'node:crypto'
import { resolveStartupProfileEnvironment } from './startup-profile-arm.js'
import { isLoopbackPortOccupied } from './port-preflight.js'
import { join } from 'node:path'
import { StartupDiagnosticsLog, startupLogPath } from './startup-diagnostics.js'
import {
  createAuthenticatedShutdownRequest,
  createSidecarReadinessProbe,
} from './local-control-client.js'
import {
  NodeSidecarSupervisor,
  type SidecarRole,
  type SidecarStartRequest,
  type SidecarStatus,
  type SidecarSupervisor,
  type SidecarSpawn,
} from './supervisor.js'
import {
  normalizeLoopbackOrigin, normalizePairedEndpoint,
  type RuntimeAuthorizationChanged,
} from '../runtime-authorization.js'

export interface RuntimePathsInput {
  readonly executablePath: string
  readonly appPath: string
  readonly resourcesPath: string
  readonly userDataPath: string
  readonly packaged: boolean
}

export interface RuntimePaths {
  readonly executablePath: string
  readonly entryPath: string
  readonly configPath: string
}

export interface RuntimeLaunchOptions {
  readonly role: SidecarRole
  readonly port: number
  readonly localExecutor?: boolean
  readonly requireIrohBridge?: boolean
}

export type RuntimeTokenFactory = () => string
export type RuntimeSupervisorFactory = (role: SidecarRole) => SidecarSupervisor

export interface RuntimeHostOptions {
  readonly paths: RuntimePathsInput
  readonly supervisorFactory: RuntimeSupervisorFactory
  readonly tokenFactory?: RuntimeTokenFactory
  readonly onAuthorizationChanged?: RuntimeAuthorizationChanged
  readonly revalidateOnStart?: boolean
  readonly environment?: Readonly<Record<string, string | undefined>>
}

export interface QuitEvent {
  preventDefault(): void
}

export interface QuitApp {
  on(event: 'before-quit', listener: (event: QuitEvent) => void): unknown
  quit(): void
}

export function resolveRuntimePaths(input: RuntimePathsInput): RuntimePaths {
  return {
    executablePath: input.executablePath,
    entryPath: input.packaged
      ? join(input.resourcesPath, 'backend', 'dist', 'src', 'index.js')
      : join(input.appPath, '..', 'dist', 'src', 'index.js'),
    configPath: join(input.userDataPath, 'bootstrap', 'runtime-config.v1.json'),
  }
}

// Migrate old saved ports at the runtime boundary without rewriting profiles.
// Child chooses its own bridge port; an isolated dev Main can override the shared default.
export function resolveRuntimeLaunchOptions(
  options: RuntimeLaunchOptions,
  packaged: boolean,
  environment: Readonly<Record<string, string | undefined>>,
): RuntimeLaunchOptions {
  if (options.role === 'child') return { ...options, port: 0 }
  const configured = !packaged && environment.SHADOW_DESKTOP_DEV_IPC === '1' ? environment.SHADOW_DESKTOP_DEV_PORT : undefined
  const port = configured === undefined ? 3124 : Number(configured)
  if ((configured !== undefined && !/^\d+$/.test(configured)) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SHADOW_DESKTOP_DEV_PORT must be an integer from 1 to 65535')
  }
  return { ...options, port }

}

export function createRuntimeLaunchToken(): string {
  return randomBytes(32).toString('base64url')
}

export class RuntimeHost {
  private readonly paths: RuntimePaths
  private developmentEntry: string | undefined
  private readonly tokenFactory: RuntimeTokenFactory
  private supervisor: SidecarSupervisor | undefined
  private launchRequest: SidecarStartRequest | undefined
  private requireIrohBridge = false
  private startPromise: Promise<SidecarStatus> | undefined
  private stopPromise: Promise<void> | undefined
  private stopping = false

  constructor(private readonly options: RuntimeHostOptions) {
    this.paths = resolveRuntimePaths(options.paths)
    this.tokenFactory = options.tokenFactory ?? createRuntimeLaunchToken
  }

  get status(): SidecarStatus {
    return this.supervisor?.status ?? { phase: 'stopped' }
  }

  get apiBase(): string | undefined {
    return this.status.phase === 'ready' ? this.status.apiBase : undefined
  }

  start(options: RuntimeLaunchOptions): Promise<SidecarStatus> {
    options = resolveRuntimeLaunchOptions(
      options, this.options.paths.packaged, this.options.environment ?? process.env,
    )
    if (this.stopping) throw new Error('Runtime host is stopping')
    if (this.launchRequest && this.status.phase === 'failed') {
      this.assertSameLaunch(options)
      const previous = this.launchRequest
      return this.supervisor!.stop().then(() => {
        this.clearFailedStart(previous)
        return this.start(options)
      })
    }
    if (this.launchRequest) {
      this.assertSameLaunch(options)
      if (this.startPromise) return this.startPromise
      if (!this.options.revalidateOnStart) return Promise.resolve(this.status)
    }

    const request: SidecarStartRequest = this.launchRequest ?? {
      role: options.role,
      executablePath: this.paths.executablePath,
      entryPath: this.developmentEntry ?? this.paths.entryPath,
      configPath: this.paths.configPath,
      launchToken: options.role === 'main' ? this.tokenFactory() : '',
      port: options.port,
      ...(options.localExecutor === undefined
        ? {}
        : { localExecutor: options.localExecutor }),
    }
    this.requireIrohBridge = Boolean(options.requireIrohBridge)
    this.launchRequest = request
    this.supervisor ??= this.options.supervisorFactory(options.role)
    const supervisor = this.supervisor
    this.startPromise = supervisor.start(request).then(async (status) => {
      if (this.stopping) throw new Error('Runtime host stopped during startup')
      if (status.phase !== 'ready') {
        await supervisor.stop()
        this.clearFailedStart(request)
        return status
      }
      if (status.role !== request.role) throw new Error('Runtime returned a mismatched role')
      const apiBase = status.role === 'child' ? normalizePairedEndpoint(status.apiBase) : normalizeLoopbackOrigin(status.apiBase)
      // An Iroh node ID names the durable peer, never a renderer origin. Only
      // accept the literal ephemeral bridge origin from inherited Child IPC.
      if (apiBase === null || (this.requireIrohBridge && (status.role !== 'child'
        || normalizeLoopbackOrigin(status.apiBase) !== status.apiBase
        || !/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(status.apiBase)))) {
        throw new Error('Runtime returned an invalid API origin')
      }
      this.options.onAuthorizationChanged?.(status.role === 'child' ? {
        apiBase, launchToken: '', deviceGrant: async () => {
          const token = await supervisor.requestChildControl?.('grant')
          return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null
        },
      } : { apiBase, launchToken: request.launchToken })
      return { ...status, apiBase }
    }).catch(async (error: unknown) => {
      await supervisor.stop()
      this.clearFailedStart(request)
      throw error
    }).finally(() => {
      if (this.options.revalidateOnStart) this.startPromise = undefined
    })
    return this.startPromise
  }

  invalidateChildGrant(): void { void this.supervisor?.requestChildControl?.('invalidateGrant') }

  requestChildLocal(operation: 'status' | 'inventory'): Promise<unknown> {
    return this.supervisor?.requestChildControl?.(operation) ?? Promise.resolve(null)
  }

  /** Called inside the bootstrap coordinator's serialized lifecycle. */
  async replaceDevelopmentBuild(entry: string): Promise<void> {
    if (this.options.paths.packaged || this.stopping || this.startPromise && this.status.phase === 'starting') {
      throw new Error('Development backend replacement is unavailable')
    }
    await this.stopActiveRuntime()
    this.launchRequest = undefined
    this.startPromise = undefined
    this.supervisor = undefined
    this.developmentEntry = entry
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    this.stopPromise = this.stopActiveRuntime()
    return this.stopPromise
  }

  private assertSameLaunch(options: RuntimeLaunchOptions): void {
    const active = this.launchRequest!
    if (
      active.role !== options.role ||
      active.port !== options.port ||
      this.requireIrohBridge !== Boolean(options.requireIrohBridge) ||
      Boolean(active.localExecutor) !== Boolean(options.localExecutor)
    ) {
      throw new Error(
        'Runtime launch role or configuration cannot change while active',
      )
    }
  }

  private async stopActiveRuntime(): Promise<void> {
    this.options.onAuthorizationChanged?.(null)
    const supervisor = this.supervisor
    if (!supervisor) return
    await supervisor.stop()
  }

  private clearFailedStart(request: SidecarStartRequest): void {
    this.options.onAuthorizationChanged?.(null)
    if (this.launchRequest !== request) return
    this.launchRequest = undefined
    this.startPromise = undefined
    this.supervisor = undefined
  }
}

export function createProductionRuntimeHost(
  paths: RuntimePathsInput,
  onAuthorizationChanged: RuntimeAuthorizationChanged,
  spawn: SidecarSpawn,
): RuntimeHost {
  // Resolve at Electron startup, not in the long-lived development launcher.
  // Every supervisor created after a failed start reuses this same environment.
  const environment = resolveStartupProfileEnvironment(paths, process.env)
  const authenticatedShutdownRequest = createAuthenticatedShutdownRequest()
  const diagnostics = new StartupDiagnosticsLog(startupLogPath(paths.userDataPath))
  return new RuntimeHost({
    paths,
    supervisorFactory: (role) =>
      new NodeSidecarSupervisor({
        spawn,
        isPortOccupied: isLoopbackPortOccupied,
        readinessProbe: createSidecarReadinessProbe({ expectedRole: role }),
        diagnosticSink: (entry) => diagnostics.write(entry),
        authenticatedShutdownRequest,
        environment: {
          ...environment,
          GITHUB_COPILOT_TOKEN_DIR: join(paths.userDataPath, 'auth', 'copilot'),
          GITHUB_COPILOT_ACCESS_TOKEN_FILE: 'access-token',
          GITHUB_COPILOT_API_KEY_FILE: 'api-key.json',
          GITHUB_COPILOT_MODELS_CACHE_FILE: 'models.json',
        },
      }),
    onAuthorizationChanged,
  })
}

export function registerRuntimeHostQuitLifecycle(
  app: QuitApp,
  host: Pick<RuntimeHost, 'stop'>,
): void {
  let quittingAfterStop = false
  let stopStarted = false
  app.on('before-quit', (event) => {
    if (quittingAfterStop) return
    event.preventDefault()
    if (stopStarted) return
    stopStarted = true
    const quitAfterStop = () => {
      quittingAfterStop = true
      app.quit()
    }
    void host.stop().then(quitAfterStop, quitAfterStop)
  })
}
