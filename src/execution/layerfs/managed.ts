import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { writePrivateFile } from '../../utils/private-file.ts'
import { projectDataPaths } from '../../utils/data-paths.ts'
import { ToolNoEffectError, ToolOutcomeUnknownError } from '../../tools/tool.ts'
import { LAYERFS_V2_PINS } from './bootstrap-pins.ts'
import { LayerFSClient, type DoctorReport, type MachineInfo, type StoreInfo } from './client.ts'
import { getLayerFSErrorCode } from './errors.ts'
import {
  LocalNodeTransport,
  WslNodeTransport,
  type LayerFSTransport,
} from './transport.ts'

const absoluteHost = z.string().min(1).refine(isAbsolute)
const absolutePosix = z.string().regex(/^\/(?!\/)/).refine((v) => !v.includes('\0') && !v.split('/').includes('..'))
const identifierSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)
const hexRevisionSchema = z.string().regex(/^[a-f0-9]{40}$/)
const imageRefSchema = z.string().regex(/^(?:[a-zA-Z0-9._/-]+@)?sha256:[a-f0-9]{64}$/)

export const win32WslInstallationSchema = z.object({
  version: z.literal(2),
  platform: z.literal('win32-wsl'),
  distribution: identifierSchema,
  wslUser: z.enum(['root', 'default']).default('root'),
  linuxNode: absolutePosix,
  apiRoot: absolutePosix,
  nativeAddon: absolutePosix,
  cliBin: absolutePosix,
  daemonBin: absolutePosix,
  helperBin: absolutePosix.optional(),
  linuxBundleDir: absolutePosix.optional(),
  defaultMachine: z.enum(['linux-host', 'docker']).default('linux-host'),
  sandboxImage: imageRefSchema.optional(),
  revision: hexRevisionSchema,
}).strict()

export const unixInstallationSchema = z.object({
  version: z.literal(2),
  platform: z.enum(['darwin', 'linux']),
  apiRoot: absoluteHost,
  nativeAddon: absoluteHost,
  cliBin: absoluteHost,
  daemonBin: absoluteHost,
  helperBin: absoluteHost.optional(),
  linuxBundleDir: absoluteHost.optional(),
  defaultMachine: z.enum(['macos-host', 'linux-host', 'docker', 'apple-container', 'lima']),
  sandboxImage: imageRefSchema.optional(),
  revision: hexRevisionSchema,
}).strict()

export const installationSchema = z.union([win32WslInstallationSchema, unixInstallationSchema])
export type LayerFSInstallation = z.infer<typeof installationSchema>

const savedInstallationSchema = z.object({
  version: z.literal(2),
  projectId: z.string().min(1),
  installation: installationSchema,
  approved: z.literal(true),
}).strict()

const phaseSchema = z.object({
  phase: z.enum(['starting', 'recovering', 'running', 'uncertain', 'stopped']),
  defaultStore: identifierSchema.optional(),
  defaultMachine: identifierSchema.optional(),
}).strict()

export class ManagedRuntimeError extends Error {
  constructor(readonly code: string, message?: string) {
    super(
      message ??
      `LayerFS 2.x managed runtime reported ${code}. Inspect runtime status and retained resources before retrying.`,
    )
    this.name = 'ManagedRuntimeError'
  }
}

export interface ManagedRuntimeStatus {
  phase: 'unconfigured' | 'stopped' | 'starting' | 'recovering' | 'running' | 'uncertain'
  connected: boolean
  ready: boolean
  ownerAttached: boolean
  workerPid: number | null
  platform?: LayerFSInstallation['platform']
  defaultMachine?: string
  defaultStore?: string
  root?: string
  legacyV1Detected?: boolean
  machine?: MachineInfo | null
  home?: Record<string, unknown> | null
}

export interface ManagedRuntimeDoctor {
  ok: boolean
  legacyV1Detected: boolean
  home?: DoctorReport
  machine?: DoctorReport
  store?: DoctorReport
  guidance?: string[]
}

export interface ManagedLayerFSOptions {
  /** Custom transport factory for unit testing without spawning real WSL/Node processes. */
  createTransport?: (installation: LayerFSInstallation, root: string) => LayerFSTransport
  /** Default store name inside the runtime's `LAYERFS_ROOT` (default: `'default'`). */
  defaultStore?: string
  /** Optional runtime identifier used for isolated v2 `LAYERFS_ROOT` derivation. */
  runtimeId?: string
}

const GUEST_MACHINES = new Set(['docker', 'apple-container', 'lima'])

/**
 * Derives the isolated LayerFS 2.x `LAYERFS_ROOT` (layout 4) for `(home, projectId, runtimeId)`.
 *
 * - macOS / Linux: `<home>/layerfs-v2/runtimes/<runtimeId>/root`
 * - Windows WSL2: `/var/lib/shadow-layerfs-v2/<sha256(home\0projectId\0runtimeId)[0..32]>`
 */
export function resolveLayerFSV2Root(
  installation: LayerFSInstallation,
  home: string,
  projectId: string,
  runtimeId = 'default',
): string {
  if (installation.platform === 'win32-wsl') {
    const hash = createHash('sha256')
      .update(`${resolve(home)}\0${projectId}\0${runtimeId}`)
      .digest('hex')
      .slice(0, 32)
    return `/var/lib/shadow-layerfs-v2/${hash}`
  }
  return join(resolve(home), 'layerfs-v2', 'runtimes', runtimeId, 'root')
}

export function resolveApiEntryPath(apiRoot: string): string {
  if (apiRoot.endsWith('.js') || apiRoot.endsWith('.mjs')) return apiRoot
  return apiRoot.startsWith('/') ? `${apiRoot.replace(/\/+$/, '')}/node/src/index.js` : join(apiRoot, 'node', 'src', 'index.js')
}

function createDefaultTransport(installation: LayerFSInstallation, root: string, logsTag: string): LayerFSTransport {
  const modulePath = resolveApiEntryPath(installation.apiRoot)
  if (installation.platform === 'win32-wsl') {
    return new WslNodeTransport({
      distribution: installation.distribution,
      wslUser: installation.wslUser,
      linuxNode: installation.linuxNode,
      modulePath,
      root,
      nativeAddon: installation.nativeAddon,
      logsTag,
    })
  }
  return new LocalNodeTransport({
    modulePath,
    root,
    nativeAddon: installation.nativeAddon,
    logsTag,
  })
}

/**
 * Per-Project LayerFS 2.x runtime owner.
 *
 * Manages:
 * - Approved v2 installation persistence at `<config>/layerfs-managed-v2.json`
 * - Legacy v1.x installation detection (`<config>/layerfs-managed.json`) without modifying it
 * - Persistent worker transport (`LocalNodeTransport` or `WslNodeTransport`) + `LayerFSClient`
 * - Explicit `setup` / `connect` / `recover` / `status` (read-only, non-activating) / `doctor` / `close`
 */
export class ManagedLayerFS {
  private transport: LayerFSTransport | null = null
  private clientInstance: LayerFSClient | null = null
  private activeInstallation: LayerFSInstallation | null = null
  private activeRoot: string | null = null
  private closed = false
  private setupOwner?: symbol

  private readonly configFile: string
  private readonly legacyConfigFile: string
  private readonly stateDir: string
  private readonly phaseFile: string
  private readonly defaultStore: string
  private readonly runtimeId: string

  constructor(
    readonly projectId: string,
    readonly home: string,
    private readonly options: ManagedLayerFSOptions = {},
  ) {
    const paths = projectDataPaths(home)
    this.configFile = join(paths.config, 'layerfs-managed-v2.json')
    this.legacyConfigFile = join(paths.config, 'layerfs-managed.json')
    this.stateDir = join(paths.state, 'layerfs-v2')
    this.phaseFile = join(this.stateDir, 'runtime-state.json')
    this.defaultStore = options.defaultStore ?? 'default'
    this.runtimeId = options.runtimeId ?? 'default'
  }

  acquireSetup(): { token: symbol; release: () => void } {
    if (this.closed || this.setupOwner) {
      throw new ToolNoEffectError('LayerFS setup/bootstrap/recovery is already owned or the Project is shutting down.')
    }
    const token = Symbol('LayerFS v2 setup owner')
    this.setupOwner = token
    return {
      token,
      release: () => {
        if (this.setupOwner === token) this.setupOwner = undefined
      },
    }
  }

  hasLegacyV1Installation(): boolean {
    return !existsSync(this.configFile) && existsSync(this.legacyConfigFile)
  }

  async configured(): Promise<boolean> {
    try {
      await stat(this.configFile)
      return true
    } catch {
      return false
    }
  }

  async approvedInstallation(): Promise<LayerFSInstallation> {
    let raw: string
    try {
      raw = await readFile(this.configFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.hasLegacyV1Installation()) {
          throw new ToolNoEffectError(
            'Legacy LayerFS v1.1 installation detected (layerfs-managed.json), which is unsupported by LayerFS 2.x. ' +
            'Legacy files were left untouched; run layerfs_bootstrap_plan / layerfs_bootstrap or layerfs_setup for LayerFS 2.x.',
          )
        }
        throw new ToolNoEffectError('No approved LayerFS 2.x installation for this Project; run layerfs_bootstrap or layerfs_setup.')
      }
      throw error
    }
    const saved = savedInstallationSchema.parse(JSON.parse(raw))
    if (saved.projectId !== this.projectId) {
      throw new ToolNoEffectError('LayerFS 2.x installation belongs to another Project.')
    }
    return saved.installation
  }

  async saveInstallation(installation: LayerFSInstallation): Promise<LayerFSInstallation> {
    const parsed = installationSchema.parse(installation)
    const document = savedInstallationSchema.parse({
      version: 2,
      projectId: this.projectId,
      installation: parsed,
      approved: true,
    })
    await mkdir(projectDataPaths(this.home).config, { recursive: true, mode: 0o700 })
    writePrivateFile(this.configFile, JSON.stringify(document, null, 2))
    return parsed
  }

  private async readPhase(): Promise<z.infer<typeof phaseSchema> | null> {
    try {
      return phaseSchema.parse(JSON.parse(await readFile(this.phaseFile, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      return { phase: 'uncertain' }
    }
  }

  private async writePhase(phase: z.infer<typeof phaseSchema>): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    writePrivateFile(this.phaseFile, JSON.stringify(phase))
  }

  /**
   * Non-activating in-process state description (never spawns a worker or starts a machine).
   */
  async describe(): Promise<ManagedRuntimeStatus> {
    const legacyV1Detected = this.hasLegacyV1Installation()
    const savedPhase = await this.readPhase()
    const connected = Boolean(this.clientInstance?.connected)
    const ownerAttached = connected
    const phase = savedPhase?.phase ?? (await this.configured() ? 'stopped' : 'unconfigured')
    return {
      phase,
      connected,
      ready: connected && phase === 'running',
      ownerAttached,
      workerPid: this.clientInstance?.workerPid ?? null,
      platform: this.activeInstallation?.platform,
      defaultMachine: savedPhase?.defaultMachine ?? this.activeInstallation?.defaultMachine,
      defaultStore: savedPhase?.defaultStore ?? this.defaultStore,
      root: this.activeRoot ?? undefined,
      legacyV1Detected,
    }
  }

  /**
   * Strictly read-only, non-activating status check.
   * Queries live home/machine state only if a transport is already connected.
   */
  async status(signal?: AbortSignal): Promise<ManagedRuntimeStatus> {
    const base = await this.describe()
    if (!this.clientInstance || !this.clientInstance.connected) {
      return base
    }
    try {
      const home = await this.clientInstance.home.get(undefined, { signal })
      const machineName = base.defaultMachine
      const machine = machineName
        ? await this.clientInstance.machine.get(machineName, { with: ['live'] }, { signal })
        : null
      const machineReady = !machine || machine.state === 'ready' || machine.state === 'running'
      return {
        ...base,
        ready: base.phase === 'running' && machineReady,
        home,
        machine,
      }
    } catch {
      return { ...base, ready: false }
    }
  }

  /**
   * Returns the active connected `LayerFSClient`, throwing `ToolNoEffectError`
   * if the runtime has not been started.
   */
  requireClient(): LayerFSClient {
    if (!this.clientInstance || !this.clientInstance.connected) {
      throw new ToolNoEffectError('LayerFS 2.x runtime is not connected; start or activate the runtime first.')
    }
    return this.clientInstance
  }

  getInstallation(): LayerFSInstallation | null {
    return this.activeInstallation
  }

  getRoot(): string | null {
    return this.activeRoot
  }

  /**
   * Starts (or reconnects) the persistent worker transport, initializes `LAYERFS_ROOT`
   * (idempotent `home.init`), configures machine daemon if specified, starts stopped
   * guest machines (`docker`/`apple-container`/`lima`), and ensures the default Store exists.
   */
  async setup(installationInput: LayerFSInstallation, signal?: AbortSignal): Promise<ManagedRuntimeStatus> {
    if (this.closed) {
      throw new ToolNoEffectError('LayerFS Project is shutting down; cannot start runtime.')
    }
    signal?.throwIfAborted()
    const installation = await this.saveInstallation(installationInput)
    const root = resolveLayerFSV2Root(installation, this.home, this.projectId, this.runtimeId)

    await this.writePhase({
      phase: 'starting',
      defaultStore: this.defaultStore,
      defaultMachine: installation.defaultMachine,
    })

    try {
      const client = await this.ensureTransport(installation, root)
      await client.home.init(undefined, { signal })

      if (installation.defaultMachine === 'linux-host' && installation.linuxBundleDir) {
        const bundledDaemon = installation.linuxBundleDir.replace(/\/+$/, '') + '/layerfs-daemon'
        try {
          await client.machine.update(
            installation.defaultMachine,
            { daemon: bundledDaemon },
            { signal },
          )
        } catch (error) {
          // Ignore Unsupported (machine doesn't accept --daemon) or InUse
          // (already configured and running a pooled sandbox across restart).
          const code = getLayerFSErrorCode(error)
          if (code !== 'Unsupported' && code !== 'InUse') throw error
        }
      }

      if (GUEST_MACHINES.has(installation.defaultMachine)) {
        const info = await client.machine.get(installation.defaultMachine, { with: ['live'] }, { signal })
        if (info.state === 'stopped') {
          await client.machine.start(installation.defaultMachine, { signal })
        }
      }

      await this.ensureDefaultStore(client, installation.defaultMachine, signal)

      await this.writePhase({
        phase: 'running',
        defaultStore: this.defaultStore,
        defaultMachine: installation.defaultMachine,
      })
      return this.status(signal)
    } catch (error) {
      await this.writePhase({
        phase: error instanceof ToolNoEffectError ? 'stopped' : 'uncertain',
        defaultStore: this.defaultStore,
        defaultMachine: installation.defaultMachine,
      })
      throw error
    }
  }

  /**
   * Restarts the worker transport, inspects `home.doctor()` and `machine.get`,
   * restarts a stopped guest machine if needed, and checks `store.doctor()`.
   */
  async recover(installationInput?: LayerFSInstallation, signal?: AbortSignal): Promise<{
    status: ManagedRuntimeStatus
    doctor: ManagedRuntimeDoctor
  }> {
    if (this.closed) {
      throw new ToolNoEffectError('LayerFS Project is shutting down; cannot recover runtime.')
    }
    signal?.throwIfAborted()
    const installation = installationInput
      ? installationSchema.parse(installationInput)
      : await this.approvedInstallation()
    const root = resolveLayerFSV2Root(installation, this.home, this.projectId, this.runtimeId)

    await this.writePhase({
      phase: 'recovering',
      defaultStore: this.defaultStore,
      defaultMachine: installation.defaultMachine,
    })

    try {
      await this.resetTransport()
      const client = await this.ensureTransport(installation, root)

      const homeDoc = await client.home.doctor(undefined, { signal })
      const machineInfo = await client.machine.get(installation.defaultMachine, { with: ['live'] }, { signal })
      if (GUEST_MACHINES.has(installation.defaultMachine) && machineInfo.state === 'stopped') {
        await client.machine.start(installation.defaultMachine, { signal })
      }
      await this.ensureDefaultStore(client, installation.defaultMachine, signal)

      const storeDoc = await client.store.doctor(this.defaultStore, { signal })
      const guidance: string[] = []
      if (storeDoc.ok === false) {
        guidance.push(
          `Store "${this.defaultStore}" reported health issues; run store.repair_mount_holders("${this.defaultStore}") if stale mount holders are present.`,
        )
      }

      await this.writePhase({
        phase: 'running',
        defaultStore: this.defaultStore,
        defaultMachine: installation.defaultMachine,
      })

      return {
        status: await this.status(signal),
        doctor: {
          ok: homeDoc.ok !== false && storeDoc.ok !== false,
          legacyV1Detected: this.hasLegacyV1Installation(),
          home: homeDoc,
          store: storeDoc,
          ...(guidance.length > 0 ? { guidance } : {}),
        },
      }
    } catch (error) {
      await this.writePhase({
        phase: error instanceof ToolNoEffectError ? 'stopped' : 'uncertain',
        defaultStore: this.defaultStore,
        defaultMachine: installation.defaultMachine,
      })
      throw error
    }
  }

  /**
   * Read-only doctor inspection when already connected; also reports legacy v1.1
   * installation artifacts without modifying them.
   */
  async doctor(signal?: AbortSignal): Promise<ManagedRuntimeDoctor> {
    const legacyV1Detected = this.hasLegacyV1Installation()
    if (legacyV1Detected) {
      return {
        ok: false,
        legacyV1Detected: true,
        guidance: [
          'Legacy LayerFS v1.1 installation (layerfs-managed.json) is unsupported by LayerFS 2.x.',
          'Re-run layerfs_bootstrap_plan / layerfs_bootstrap or layerfs_setup to install LayerFS 2.x.',
        ],
      }
    }
    if (!this.clientInstance || !this.clientInstance.connected) {
      return {
        ok: false,
        legacyV1Detected: false,
        guidance: ['LayerFS 2.x runtime is not connected; run layerfs_runtime_start to initialize.'],
      }
    }
    const home = await this.clientInstance.home.doctor(undefined, { signal })
    const machineName = this.activeInstallation?.defaultMachine
    const machine = machineName
      ? await this.clientInstance.machine.doctor(machineName, undefined, { signal })
      : undefined
    let store: DoctorReport | undefined
    try {
      store = await this.clientInstance.store.doctor(this.defaultStore, { signal })
    } catch {
      store = { ok: false }
    }
    const guidance: string[] = []
    if (store?.ok === false) {
      guidance.push(`Inspect Store "${this.defaultStore}" and run repair_mount_holders if needed.`)
    }
    return {
      ok: home.ok !== false && machine?.ok !== false && store?.ok !== false,
      legacyV1Detected: false,
      home,
      machine,
      store,
      ...(guidance.length > 0 ? { guidance } : {}),
    }
  }

  async close(): Promise<void> {
    this.closed = true
    try {
      await this.resetTransport()
      const current = await this.readPhase()
      if (current && current.phase === 'running') {
        await this.writePhase({ ...current, phase: 'stopped' })
      }
    } catch (error) {
      await this.writePhase({ phase: 'uncertain' }).catch(() => {})
      throw new ToolOutcomeUnknownError(
        `LayerFS 2.x shutdown failed cleanly: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  private async ensureTransport(installation: LayerFSInstallation, root: string): Promise<LayerFSClient> {
    if (this.clientInstance && this.clientInstance.connected && this.activeRoot === root) {
      return this.clientInstance
    }
    await this.resetTransport()
    const logsTag = `${this.projectId}:${this.runtimeId}`.slice(0, 128)
    const transport = this.options.createTransport
      ? this.options.createTransport(installation, root)
      : createDefaultTransport(installation, root, logsTag)
    const client = new LayerFSClient(transport)
    await client.start()
    this.transport = transport
    this.clientInstance = client
    this.activeInstallation = installation
    this.activeRoot = root
    return client
  }

  private async resetTransport(): Promise<void> {
    const client = this.clientInstance
    this.clientInstance = null
    this.transport = null
    if (client) {
      await client.close()
    }
  }

  private async ensureDefaultStore(
    client: LayerFSClient,
    machine: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const listed = await client.store.list(undefined, { signal })
    const items: StoreInfo[] = Array.isArray(listed) ? listed : (listed.items ?? [])
    const exists = items.some((item) => item.store === this.defaultStore || item.name === this.defaultStore)
    if (exists) return
    try {
      await client.store.create(this.defaultStore, { machine }, { signal })
    } catch (error) {
      if (getLayerFSErrorCode(error) !== 'Exists') throw error
    }
  }
}

const managedInstances = new Map<string, ManagedLayerFS>()

export function managedLayerFS(
  projectId: string,
  home: string,
  create?: () => ManagedLayerFS,
): ManagedLayerFS {
  const key = `${resolve(home)}\0${projectId}`
  let instance = managedInstances.get(key)
  if (!instance) {
    instance = create?.() ?? new ManagedLayerFS(projectId, home)
    managedInstances.set(key, instance)
  }
  return instance
}

export async function closeManagedLayerFS(projectId: string, home: string): Promise<void> {
  const key = `${resolve(home)}\0${projectId}`
  const instance = managedInstances.get(key)
  if (!instance) return
  managedInstances.delete(key)
  await instance.close()
}

export const LAYERFS_V2_DEFAULT_PIN = LAYERFS_V2_PINS
