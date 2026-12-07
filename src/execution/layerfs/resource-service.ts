import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { ExecutionContext } from '../../tools/context.ts'
import { ToolNoEffectError, ToolOutcomeUnknownError, type ToolResult } from '../../tools/tool.ts'
import { writePrivateFile } from '../../utils/private-file.ts'
import { assertLayerFSSetupOwner } from './bootstrap.ts'
import type { LayerFSClient } from './client.ts'
import { operationResources, reserveOperation, type ActiveReservation } from './coordination.ts'
import { executeLayerFSCommand } from './exec-engine.ts'
import { hasLayerFSHostAuthority } from './host-authority.ts'
import {
  ManagedLayerFS,
  installationSchema,
  managedLayerFS,
  resolveLayerFSV2Root,
  type LayerFSInstallation,
  type ManagedRuntimeStatus,
} from './managed.ts'
import { validateV2MutationReceipt, validateV2PublicationReceipt } from './publication-receipt.ts'
import type { LayerFSContextLeaseFactory } from './remote-lease.ts'
import { LayerFSResourceCatalog, resourceSchema, type LayerFSResource } from './resources.ts'
import { sdkLauncher } from './sdk-launcher.ts'
import { LayerFSWorkspaces } from './workspace-create.ts'
import {
  branchWorkspaceProjectRef,
  branchWorkspaceV4,
  parseBranchWorkspace,
  type LayerFSBranchWorkspaceV4,
} from './workspace-identity.ts'

const idSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)

const runtimeRecordSchema = z.object({
  version: z.literal(2),
  projectId: z.string().min(1),
  runtimeId: idSchema,
  owner: z.string().min(1),
  installation: installationSchema,
  phase: z.enum(['planned', 'starting', 'ready', 'unknown']),
}).strict()

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export interface ResourceRuntime {
  describe(): Promise<ManagedRuntimeStatus>
  status(signal?: AbortSignal): Promise<ManagedRuntimeStatus>
  setup(installation: LayerFSInstallation, signal?: AbortSignal): Promise<ManagedRuntimeStatus>
  recover(installation?: LayerFSInstallation, signal?: AbortSignal): Promise<{
    status: ManagedRuntimeStatus
    doctor: unknown
  }>
  requireClient(): LayerFSClient
  getRoot(): string | null
  close(): Promise<void>
}

export interface ResourceDependencies {
  installation?: () => Promise<LayerFSInstallation>
  runtime?: (home: string, runtimeId: string) => ResourceRuntime
}

const READ_ONLY_ACTIONS = new Set([
  'list',
  'branches',
  'history',
  'status',
  'diff',
  'diff_commits',
  'commit_diff',
  'file_history',
  'blame',
  'read',
  'search',
])

const ALLOWED_ACTIONS = new Set([
  'ensure_ready',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'apply',
  'blame',
  'commit_diff',
  'file_history',
  'project_export',
  'diff_commits',
  'list',
  'branches',
  'history',
  'diff',
  'merge',
  'publish',
  'fork',
  'branch_workspace',
  'status',
  'read',
  'write',
  'search',
  'exec',
])

const ACTIVE_WORKSPACE_ACTIONS = new Set([
  'ensure_ready',
  'read',
  'write',
  'search',
  'exec',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'apply',
  'blame',
  'commit_diff',
  'file_history',
  'merge',
  'publish',
  'project_export',
])

/**
 * Project-owned LayerFS 2.x catalog, runtime lifecycle, and operation orchestrator.
 *
 * - Stores v2 state in `<home>/layerfs-v2-catalog` (isolated from legacy v1.1 `layerfs-catalog`).
 * - Runs all operations directly over `LayerFSClient` (`@layerfs/node` worker transport)
 *   with TypeScript-native SQLite/JSONL coordination (`reserveOperation`).
 * - Enforces strictly non-activating `runtimeStatus` and `observe` (`v:layerfs/`).
 */
export class LayerFSResources {
  readonly catalog: LayerFSResourceCatalog
  private readonly root: string
  private readonly runtimes = new Map<string, ResourceRuntime>()
  private readonly workspaces = new Map<string, LayerFSWorkspaces>()
  private readonly lifecycle = new Map<string, Promise<unknown>>()
  private closed = false

  constructor(
    readonly projectId: string,
    readonly home: string,
    private readonly dependencies: ResourceDependencies = {},
  ) {
    this.root = join(home, 'layerfs-v2-catalog')
    this.catalog = new LayerFSResourceCatalog(this.root, projectId)
  }

  private runtimeHome(id: string): string {
    return join(this.root, 'runtimes', idSchema.parse(id))
  }

  private runtimeFile(id: string): string {
    return join(this.runtimeHome(id), 'runtime.json')
  }

  private async record(id: string): Promise<z.infer<typeof runtimeRecordSchema>> {
    const value = runtimeRecordSchema.parse(JSON.parse(await readFile(this.runtimeFile(id), 'utf8')))
    if (value.projectId !== this.projectId || value.runtimeId !== id) {
      throw new ToolNoEffectError('Runtime catalog identity mismatch.')
    }
    return value
  }

  private runtime(id: string): ResourceRuntime {
    let runtime = this.runtimes.get(id)
    if (!runtime) {
      runtime = this.dependencies.runtime?.(this.runtimeHome(id), id) ??
        new ManagedLayerFS(this.projectId, this.runtimeHome(id), { runtimeId: id })
      this.runtimes.set(id, runtime)
    }
    return runtime
  }

  private assertOwner(context: ExecutionContext): void {
    assertLayerFSSetupOwner(context)
    if (context.projectId !== this.projectId) {
      throw new ToolNoEffectError('Current-Project owner context required.')
    }
    context.signal.throwIfAborted()
  }

  async runtimePlan(id: string, context: ExecutionContext) {
    this.assertOwner(context)
    const installation = await (
      this.dependencies.installation?.() ??
      managedLayerFS(this.projectId, this.home).approvedInstallation()
    )
    const value = runtimeRecordSchema.parse({
      version: 2,
      projectId: this.projectId,
      runtimeId: id,
      owner: context.sessionId,
      installation,
      phase: 'planned',
    })
    await mkdir(this.runtimeHome(id), { recursive: true, mode: 0o700 })
    await writeFile(this.runtimeFile(id), JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 })
    return {
      runtimeId: id,
      installation: {
        platform: installation.platform,
        defaultMachine: installation.defaultMachine,
        ...(installation.platform === 'win32-wsl' ? { distribution: installation.distribution } : {}),
        fingerprint: digest(installation),
      },
      phase: 'planned',
      resourcesRetained: true,
    }
  }

  async runtimeStart(id: string, context: ExecutionContext) {
    this.assertOwner(context)
    return this.beginLifecycle(id, () => this.runtimeTransition(id, context, false))
  }

  async runtimeRecover(id: string, context: ExecutionContext) {
    this.assertOwner(context)
    return this.beginLifecycle(id, () => this.runtimeTransition(id, context, true))
  }

  private beginLifecycle<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.closed) throw new ToolNoEffectError('LayerFS Project is shutting down; no runtime activation.')
    if (this.lifecycle.has(id)) throw new ToolNoEffectError('Runtime start/recovery is already admitted; inspect status.')
    const operation = run().finally(() => {
      if (this.lifecycle.get(id) === operation) this.lifecycle.delete(id)
    })
    this.lifecycle.set(id, operation)
    return operation
  }

  private async runtimeTransition(
    id: string,
    context: Pick<ExecutionContext, 'sessionId' | 'signal'>,
    recovery: boolean,
    admissionSignal = context.signal,
    trigger: 'explicit' | 'workspace' = 'explicit',
  ) {
    if (this.closed) throw new ToolNoEffectError('LayerFS Project is shutting down; no runtime activation.')
    await this.record(id)

    const lease = join(this.runtimeHome(id), 'start-lease.json')
    try {
      await writeFile(
        lease,
        JSON.stringify({ owner: context.sessionId, action: recovery ? 'recover' : 'start', trigger }),
        { flag: 'wx', mode: 0o600 },
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ToolNoEffectError('Runtime start is already admitted or unresolved; inspect status, no replay.')
      }
      throw error
    }

    try {
      const current = await this.record(id)
      if (current.phase !== 'planned' && current.phase !== 'ready') {
        throw new ToolOutcomeUnknownError('Runtime startup is unresolved; inspect retained state, no replay.')
      }
      if ((recovery || trigger === 'workspace') && current.phase !== 'ready') {
        throw new ToolNoEffectError(
          'Recovery/lazy activation requires a previously ready runtime; initial startup cannot be replayed.',
        )
      }
      if (current.phase === 'ready') {
        const status = await this.runtime(id).status(context.signal)
        if (recovery) {
          if (status.phase !== 'running' || status.ownerAttached !== false) {
            throw new ToolNoEffectError(
              'Recovery requires retained running state with no attached owner; stopped, attached or uncertain owners cannot be recovered.',
            )
          }
        } else if (status.phase !== 'stopped') {
          throw new ToolNoEffectError(
            'Runtime start already consumed; only a confirmed normally stopped worker can restart. Inspect runtime_status.',
          )
        }
      }

      context.signal.throwIfAborted()
      admissionSignal.throwIfAborted()
      if (this.closed) throw new ToolNoEffectError('LayerFS Project is shutting down; no worker was dispatched.')

      writePrivateFile(this.runtimeFile(id), JSON.stringify({ ...current, phase: 'starting' }))
      try {
        if (recovery) {
          await this.runtime(id).recover(current.installation, context.signal)
        } else {
          await this.runtime(id).setup(current.installation, context.signal)
        }
        writePrivateFile(this.runtimeFile(id), JSON.stringify({ ...current, phase: 'ready' }))
      } catch (error) {
        writePrivateFile(
          this.runtimeFile(id),
          JSON.stringify({ ...current, phase: error instanceof ToolNoEffectError ? current.phase : 'unknown' }),
        )
        throw error
      }
    } finally {
      await unlink(lease)
    }
    return this.runtimeStatus(id, context.signal)
  }

  private async ensureWorkspaceRuntime(id: string, context: ExecutionContext): Promise<void> {
    context.signal.throwIfAborted()
    if (this.closed) throw new ToolNoEffectError('LayerFS Project is shutting down; no workspace dispatch.')

    const operation =
      this.lifecycle.get(id) ??
      this.beginLifecycle(id, () => this.activateWorkspaceRuntime(id, context.sessionId, context.signal))

    await new Promise<void>((resolveWait, rejectWait) => {
      const abort = () => {
        context.signal.removeEventListener('abort', abort)
        rejectWait(context.signal.reason)
      }
      context.signal.addEventListener('abort', abort, { once: true })
      operation.then(
        () => {
          context.signal.removeEventListener('abort', abort)
          resolveWait()
        },
        (error) => {
          context.signal.removeEventListener('abort', abort)
          rejectWait(error)
        },
      )
      if (context.signal.aborted) abort()
    })

    context.signal.throwIfAborted()
    if (this.closed) throw new ToolNoEffectError('LayerFS Project is shutting down; no workspace dispatch.')
  }

  private async activateWorkspaceRuntime(
    id: string,
    sessionId: string,
    admissionSignal: AbortSignal,
  ): Promise<void> {
    if ((await this.record(id)).phase !== 'ready') {
      throw new ToolNoEffectError(
        'Runtime startup is not settled; inspect runtime_status. No automatic startup replay.',
      )
    }
    try {
      await stat(join(this.runtimeHome(id), 'start-lease.json'))
      throw new ToolNoEffectError(
        'Runtime start/recovery admission is retained outside this service; inspect status, no automatic takeover.',
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    admissionSignal.throwIfAborted()

    const signal = AbortSignal.timeout(360_000)
    const runtime = this.runtime(id)
    const state = await runtime.describe()
    if (state.phase === 'running' && state.ownerAttached === true && state.connected) {
      return
    }
    const stopped = state.phase === 'stopped'
    const recoverable = state.phase === 'running' && state.ownerAttached === false
    if (!stopped && !recoverable) {
      throw new ToolNoEffectError(
        'Runtime ownership/startup is unresolved; inspect runtime_status. No automatic recovery or resource repair.',
      )
    }
    const result = await this.runtimeTransition(id, { sessionId, signal }, recoverable, admissionSignal, 'workspace')
    if (!result.ready) {
      throw new ToolOutcomeUnknownError(
        'Runtime activation returned without confirmed LayerFS 2.x readiness; no workspace operation was dispatched.',
      )
    }
  }

  /** Strictly read-only, non-activating status inspection. */
  async runtimeStatus(id: string, signal: AbortSignal) {
    const value = await this.record(id)
    const live = await this.runtime(id).status(signal)
    let admissionRetained = false
    try {
      await stat(join(this.runtimeHome(id), 'start-lease.json'))
      admissionRetained = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const ready = !admissionRetained && value.phase === 'ready' && live.ready === true && live.connected === true
    const phase = admissionRetained
      ? (value.phase === 'starting' ? 'starting' : 'unknown')
      : ready
        ? 'ready'
        : value.phase === 'ready'
          ? (live.phase === 'stopped' ? 'stopped' : 'unknown')
          : value.phase
    const recoveryCandidate = !admissionRetained && value.phase === 'ready' && live.phase === 'running' && live.ownerAttached === false
    return {
      runtimeId: id,
      recordPhase: value.phase,
      phase,
      ready,
      owner: value.owner,
      recoveryCandidate,
      next: phase === 'planned' || phase === 'stopped'
        ? 'layerfs_runtime_start'
        : ready
          ? 'layerfs_runtime_context'
          : recoveryCandidate
            ? 'layerfs_runtime_recover'
            : 'inspect_retained_state',
      message: phase === 'stopped'
        ? 'Worker stopped normally. Registered workspace use can lazily activate this same runtime; a direct authorized session may also use runtime_start. Status itself never starts it.'
        : undefined,
      result: live,
    }
  }

  async runtimeContext(id: string, context: ExecutionContext, _sourceName?: string, leaseFactory?: LayerFSContextLeaseFactory) {
    this.assertOwner(context)
    const record = await this.record(id)
    if (record.phase !== 'ready') {
      throw new ToolNoEffectError('Only a ready runtime may provide its SDK launcher.')
    }
    if (leaseFactory && !hasLayerFSHostAuthority(context, 'runtime_context')) {
      throw new ToolNoEffectError('Remote context lease requires exact host action admission')
    }
    const root = this.runtime(id).getRoot() ?? resolveLayerFSV2Root(record.installation, this.runtimeHome(id), this.projectId, id)
    const launcher = join(this.runtimeHome(id), `sdk-exec-${randomUUID()}.mjs`)
    writePrivateFile(
      launcher,
      sdkLauncher({
        root,
        apiRoot: record.installation.apiRoot,
        nativeAddon: record.installation.nativeAddon,
        defaultStore: 'default',
        defaultMachine: record.installation.defaultMachine,
      }),
    )
    return {
      runtimeId: id,
      root,
      apiRoot: record.installation.apiRoot,
      nativeAddon: record.installation.nativeAddon,
      defaultMachine: record.installation.defaultMachine,
      executable: record.installation.platform === 'win32-wsl' ? record.installation.linuxNode : process.execPath,
      launcher,
      env: record.installation.platform === 'win32-wsl' ? {} : { ELECTRON_RUN_AS_NODE: '1' },
      ...(record.installation.platform === 'win32-wsl'
        ? { distribution: record.installation.distribution, linuxNode: record.installation.linuxNode }
        : {}),
      usage: 'Run executable launcher <absolute-script.mjs> [args...]. Script exports default async ({ layerfs, client, root, defaultStore, defaultMachine, args }) => {...}.',
    }
  }

  async register(input: unknown, context: ExecutionContext): Promise<LayerFSResource> {
    this.assertOwner(context)
    const value = resourceSchema.parse(input)
    const record = await this.record(value.runtimeId)
    if (record.phase !== 'ready') {
      throw new ToolNoEffectError('Runtime is not ready.')
    }
    const client = this.runtime(value.runtimeId).requireClient()
    const projectRef = `${value.store}/${value.layerfsProject}`
    const commit = await client.commit.get(projectRef, value.baselineRef, { detail: true }, { signal: context.signal })
    if (!commit || (commit.commit !== undefined && commit.commit !== value.baselineRef)) {
      throw new ToolNoEffectError('Official LayerFS 2.x baseline commit is unavailable.')
    }
    return this.catalog.register(value)
  }

  /**
   * Native LayerFS 2.x project onboarding: imports an existing host directory into
   * `<store>/<layerfsProject>` via `client.project.init` (creating the Store if absent),
   * resolves the machine and immutable baseline commit directly from the receipt, and
   * registers the resource in the Project catalog in one call.
   */
  async projectInit(input: Record<string, unknown>, context: ExecutionContext): Promise<{
    resource: LayerFSResource
    initReceipt: Record<string, unknown>
  }> {
    this.assertOwner(context)
    const runtimeId = idSchema.parse(input.runtimeId)
    const record = await this.record(runtimeId)
    if (record.phase !== 'ready') {
      throw new ToolNoEffectError('Runtime is not ready; run layerfs_runtime_start first.')
    }
    const store = input.store !== undefined ? idSchema.parse(input.store) : 'default'
    const layerfsProject = idSchema.parse(input.layerfsProject ?? input.name)
    const name = idSchema.parse(input.name ?? layerfsProject)
    const sourceFolder = String(input.sourceFolder ?? '')
    if (!sourceFolder || sourceFolder.includes('\0')) {
      throw new ToolNoEffectError('Valid absolute sourceFolder path on the LayerFS runtime host is required.')
    }
    const sandboxMode = input.sandboxMode === 'sandbox' ? 'sandbox' : 'host'
    const image = typeof input.image === 'string' && input.image ? input.image : undefined
    if (sandboxMode === 'sandbox' && !image) {
      throw new ToolNoEffectError('An immutable sha256 image reference is required when sandboxMode is "sandbox".')
    }

    const client = this.runtime(runtimeId).requireClient()
    // Ensure the target Store exists (idempotent: Exists is acceptable).
    try {
      await client.store.get(store, undefined, { signal: context.signal })
    } catch {
      await client.store.create(
        store,
        { machine: typeof input.machine === 'string' ? input.machine : record.installation.defaultMachine },
        { signal: context.signal },
      )
    }

    const projectRef = `${store}/${layerfsProject}`
    const initReceipt = await client.project.init(projectRef, sourceFolder, { detail: true }, { signal: context.signal })
    if (typeof initReceipt?.commit !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(initReceipt.commit)) {
      throw new ToolOutcomeUnknownError('LayerFS project.init returned without an immutable baseline commit ID.')
    }
    const machine =
      typeof input.machine === 'string'
        ? input.machine
        : typeof initReceipt.machine === 'string'
          ? initReceipt.machine
          : record.installation.defaultMachine

    const resource = this.catalog.register({
      name,
      runtimeId,
      store,
      layerfsProject,
      machine,
      sandboxMode,
      baselineRef: initReceipt.commit,
      ...(image ? { image } : {}),
      source: input.source as { repository: string; commit: string },
    })
    return { resource, initReceipt }
  }

  private journalBase(value: LayerFSResource): string {
    return join(this.root, 'operations', value.runtimeId, `${value.store}__${value.layerfsProject}.jsonl`)
  }

  ready(revision: string): LayerFSResource {
    return this.catalog.get(revision)
  }

  /** Dedicated read-only, non-activating observational allowlist for `v:layerfs/`. */
  async observe(action: string, args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    if (!['branches', 'history', 'diff_commits', 'commit_diff'].includes(action)) {
      throw new ToolNoEffectError('Observation is read-only.')
    }
    if (typeof args.workspace !== 'string') {
      throw new ToolNoEffectError('Registered workspace required.')
    }
    const binding = parseBranchWorkspace(args.workspace)
    if ((action === 'diff_commits' || action === 'commit_diff') &&
      ![args.ref, args.from ?? args.branch].every((ref) => typeof ref === 'string' && /^(?:[a-f0-9]{2})+$/.test(ref) && ref.length <= 256)) {
      throw new ToolNoEffectError('Immutable commit IDs required.')
    }
    const result = await this.execute(
      action,
      { ...args, ...(action === 'history' ? { branch: binding.branch } : {}) },
      context,
    )
    if (typeof result !== 'string') throw new Error('Invalid observation receipt.')
    return result
  }

  async execute(
    action: string,
    args: Record<string, unknown>,
    context: ExecutionContext,
    lifecycle?: { observe: (text: string) => void },
  ): Promise<ToolResult> {
    if (context.projectId !== this.projectId || context.remoteWorkdir || context.recoveringToolCall) {
      throw new ToolNoEffectError('Invalid resource execution context; no replay/fallback.')
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      throw new ToolNoEffectError('Unsupported resource operation.')
    }

    for (const key of ['branch', 'ref', 'name']) {
      if (
        args[key] !== undefined &&
        (typeof args[key] !== 'string' ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/.test(String(args[key])) ||
          String(args[key]).split('/').includes('..'))
      ) {
        throw new ToolNoEffectError(`Invalid ${key}.`)
      }
    }

    const binding: LayerFSBranchWorkspaceV4 | undefined =
      typeof args.workspace === 'string' ? parseBranchWorkspace(args.workspace) : undefined
    if (binding && !this.catalog.hasWorkspace(String(args.workspace))) {
      throw new ToolNoEffectError('Workspace was not minted by this Project resource service; forged identity refused.')
    }
    if (['write', 'exec', 'mkdir', 'rm', 'cp', 'mv', 'apply'].includes(action) && binding?.branch === 'main') {
      throw new ToolNoEffectError('main is readonly.')
    }

    const value = this.ready(String(binding?.resourceId ?? args.resourceId))
    if (
      binding &&
      (binding.ownerProject !== this.projectId ||
        binding.runtimeId !== value.runtimeId ||
        binding.store !== value.store ||
        binding.project !== value.layerfsProject ||
        binding.machine !== value.machine)
    ) {
      throw new ToolNoEffectError('Workspace immutable catalog binding mismatch.')
    }

    if (action === 'ensure_ready') {
      if (!binding) throw new ToolNoEffectError('Registered workspace required.')
      await this.ensureWorkspaceRuntime(value.runtimeId, context)
      return JSON.stringify({ ok: true, runtimeId: value.runtimeId })
    }

    if (binding && ACTIVE_WORKSPACE_ACTIONS.has(action)) {
      await this.ensureWorkspaceRuntime(value.runtimeId, context)
    }

    if ((await this.record(value.runtimeId)).phase !== 'ready') {
      throw new ToolNoEffectError('Runtime catalog is not ready.')
    }

    const client = this.runtime(value.runtimeId).requireClient()
    context.signal.throwIfAborted()
    if (this.closed) {
      throw new ToolNoEffectError('LayerFS Project is shutting down; no workspace dispatch.')
    }

    const projectRef = `${value.store}/${value.layerfsProject}`
    const isReadOnly = READ_ONLY_ACTIONS.has(action)
    let reservation: ActiveReservation | undefined

    if (!isReadOnly) {
      const resources = operationResources(action, args)
      reservation = await reserveOperation({
        baseJournal: this.journalBase(value),
        project: projectRef,
        action,
        resources,
      })
    }

    try {
      if (reservation) {
        await reservation.appendPhase(`${action}-dispatched`)
      }

      const result = await this.dispatchClientAction(client, value, projectRef, binding, action, args, context, lifecycle)

      if (action === 'branch_workspace') {
        const candidate = (result as { workspace?: string })?.workspace
        if (typeof candidate !== 'string') {
          throw new ToolOutcomeUnknownError('Missing official workspace binding receipt.')
        }
        const minted = parseBranchWorkspace(candidate)
        if (
          minted.ownerProject !== this.projectId ||
          minted.runtimeId !== value.runtimeId ||
          minted.resourceId !== value.revision ||
          minted.store !== value.store ||
          minted.project !== value.layerfsProject ||
          minted.branch !== args.branch
        ) {
          throw new ToolOutcomeUnknownError('Invalid workspace binding receipt.')
        }
        this.catalog.bindWorkspace(candidate)
      }

      if (reservation) {
        reservation.release(typeof result === 'object' && result !== null ? result : { ok: true, value: result })
      }
      return JSON.stringify({ ok: true, result })
    } catch (error) {
      if (reservation && error instanceof ToolNoEffectError) {
        reservation.release({ ok: false, refused: error.message })
      }
      throw error
    }
  }

  private async dispatchClientAction(
    client: LayerFSClient,
    value: LayerFSResource,
    projectRef: string,
    binding: LayerFSBranchWorkspaceV4 | undefined,
    action: string,
    args: Record<string, unknown>,
    context: ExecutionContext,
    lifecycle?: { observe: (text: string) => void },
  ): Promise<unknown> {
    const branch = binding?.branch ?? (typeof args.branch === 'string' ? args.branch : undefined)
    const signal = context.signal

    switch (action) {
      case 'list':
        return client.sandbox.list({ project: projectRef }, { signal })
      case 'branches':
        return client.branch.list(
          projectRef,
          {
            ...(typeof args.limit === 'number' ? { limit: args.limit } : { limit: 100 }),
            ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
          },
          { signal },
        )
      case 'history':
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        return client.commit.list(
          projectRef,
          branch,
          {
            ...(typeof args.limit === 'number' ? { limit: args.limit } : { limit: 100 }),
            ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
          },
          { signal },
        )
      case 'diff_commits':
      case 'commit_diff': {
        const ref = String(args.ref ?? '')
        if (!ref) throw new ToolNoEffectError('Missing ref.')
        const from = typeof args.from === 'string' ? args.from : typeof args.branch === 'string' ? args.branch : undefined
        return client.commit.diff(
          projectRef,
          ref,
          {
            ...(from ? { from } : {}),
            ...(typeof args.path === 'string' ? { path: args.path } : {}),
            ...(args.withPatch === true ? { with: ['patch'] } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : { limit: 100 }),
            ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
          },
          { signal },
        )
      }
      case 'fork': {
        const newBranch = String(args.branch ?? '')
        const sourceRef = String(args.ref ?? '')
        if (!newBranch || !sourceRef) throw new ToolNoEffectError('Missing branch or ref.')
        return client.branch.fork(projectRef, newBranch, sourceRef, undefined, { signal })
      }
      case 'branch_workspace': {
        const targetBranch = String(args.branch ?? '')
        if (!targetBranch) throw new ToolNoEffectError('Missing branch.')
        await client.branch.get(projectRef, targetBranch, { signal })
        const workspace = branchWorkspaceV4({
          store: value.store,
          project: value.layerfsProject,
          branch: targetBranch,
          machine: value.machine,
          ownerProject: this.projectId,
          runtimeId: value.runtimeId,
          resourceId: value.revision,
        })
        return { workspace }
      }
      case 'merge': {
        const targetBranch = String(args.branch ?? '')
        const fromRef = String(args.ref ?? '')
        const into = typeof args.name === 'string' ? args.name : undefined
        const receipt = await client.branch.merge(
          projectRef,
          targetBranch,
          fromRef,
          {
            ...(into ? { into } : {}),
            ...(typeof args.message === 'string' ? { message: args.message } : {}),
            ...(typeof args.expected === 'string' ? { expected: args.expected } : {}),
          },
          { signal },
        )
        return validateV2PublicationReceipt('merge', receipt, { branch: into ?? targetBranch })
      }
      case 'publish': {
        const sourceBranch = String(args.branch ?? '')
        const receipt = await client.branch.publish(
          projectRef,
          sourceBranch,
          {
            ...(typeof args.ref === 'string' ? { at: args.ref } : {}),
            ...(typeof args.expected === 'string' ? { expected: args.expected } : {}),
          },
          { signal },
        )
        return validateV2PublicationReceipt('publish', receipt, { branch: sourceBranch })
      }
      case 'status':
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        return client.file.stat(projectRef, branch, '/', undefined, { signal })
      case 'read': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const p = String(args.path ?? '/')
        const st = await client.file.stat(projectRef, branch, p, undefined, { signal })
        const kind = st.kind ?? st.type
        if (kind === 'dir' || kind === 'directory') {
          const listing = await client.file.list(
            projectRef,
            branch,
            p,
            {
              ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
              ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
            },
            { signal },
          )
          return { kind: 'dir', path: p, entries: listing.items, next_cursor: listing.next_cursor ?? null }
        }
        const readRes = await client.file.read(
          projectRef,
          branch,
          p,
          {
            ...(typeof args.offset === 'number' ? { line: args.offset } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          },
          { signal },
        )
        return { kind: 'file', path: p, ...readRes }
      }
      case 'write': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const p = String(args.path ?? '')
        if (!p) throw new ToolNoEffectError('Missing path.')
        if (typeof args.match === 'string') {
          const receipt = await client.file.edit(
            projectRef,
            branch,
            p,
            {
              old_string: args.match,
              new_string: String(args.content ?? ''),
              replace_all: args.flag === 'g',
            },
            { signal },
          )
          return validateV2MutationReceipt(receipt, { branch })
        }
        const receipt = await client.file.write(
          projectRef,
          branch,
          p,
          String(args.content ?? ''),
          undefined,
          { signal },
        )
        return validateV2MutationReceipt(receipt, { branch })
      }
      case 'search': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const handler = String(args.handler ?? 'grep')
        const query = String(args.query ?? '')
        const searchPath = typeof args.path === 'string' ? args.path : '/'
        if (handler === 'glob') {
          return client.file.glob(
            projectRef,
            branch,
            query,
            searchPath,
            {
              ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
              ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
            },
            { signal },
          )
        }
        return client.file.grep(
          projectRef,
          branch,
          query,
          searchPath,
          {
            ...(typeof args.include === 'string' ? { include: args.include } : {}),
            ...(typeof args.exclude === 'string' ? { exclude: args.exclude } : {}),
            ...(typeof args.context === 'number' ? { context: args.context } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
          },
          { signal },
        )
      }
      case 'exec': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const command = String(args.command ?? '')
        if (!command) throw new ToolNoEffectError('Missing command.')
        return executeLayerFSCommand(
          client,
          {
            runtimeId: value.runtimeId,
            projectRef,
            branch,
            machine: value.machine,
            sandboxMode: value.sandboxMode,
            image: value.image,
          },
          {
            command,
            ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
            ...(args.env && typeof args.env === 'object' ? { env: args.env as Record<string, string> } : {}),
            ...(typeof args.outputLimitBytes === 'number' ? { outputLimitBytes: args.outputLimitBytes } : {}),
            onOutput: lifecycle ? (text) => lifecycle.observe(text) : undefined,
            signal,
          },
        )
      }
      case 'mkdir': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const opts = {
          ...(typeof args.message === 'string' ? { message: args.message } : {}),
          ...(typeof args.expected === 'string' ? { expected: args.expected } : {}),
        }
        const receipt = await client.file.mkdir(projectRef, branch, String(args.path), Object.keys(opts).length ? opts : undefined, { signal })
        return validateV2MutationReceipt(receipt, { branch })
      }
      case 'rm': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const receipt = await client.file.rm(
          projectRef,
          branch,
          String(args.path),
          {
            ...(args.recursive === true ? { recursive: true } : {}),
            ...(typeof args.message === 'string' ? { message: args.message } : {}),
            ...(typeof args.expected === 'string' ? { expected: args.expected } : {}),
          },
          { signal },
        )
        return validateV2MutationReceipt(receipt, { branch })
      }
      case 'cp': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const opts = {
          ...(typeof args.message === 'string' ? { message: args.message } : {}),
          ...(typeof args.expected === 'string' ? { expected: args.expected } : {}),
        }
        const receipt = await client.file.cp(projectRef, branch, String(args.from), String(args.to), Object.keys(opts).length ? opts : undefined, { signal })
        return validateV2MutationReceipt(receipt, { branch })
      }
      case 'mv': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const opts = {
          ...(typeof args.message === 'string' ? { message: args.message } : {}),
          ...(typeof args.expected === 'string' ? { expected: args.expected } : {}),
        }
        const receipt = await client.file.mv(projectRef, branch, String(args.from), String(args.to), Object.keys(opts).length ? opts : undefined, { signal })
        return validateV2MutationReceipt(receipt, { branch })
      }
      case 'apply': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const opts = {
          ...(typeof args.message === 'string' ? { message: args.message } : {}),
          ...(typeof args.expected === 'string' ? { expected: args.expected } : {}),
        }
        const receipt = await client.file.apply(projectRef, branch, args.ops ?? args.changes, Object.keys(opts).length ? opts : undefined, { signal })
        return validateV2MutationReceipt(receipt, { branch })
      }
      case 'blame': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        const opts = {
          ...(typeof args.line === 'number' ? { line: args.line } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        }
        return client.file.blame(projectRef, branch, String(args.path), Object.keys(opts).length ? opts : undefined, { signal })
      }
      case 'file_history': {
        if (!branch) throw new ToolNoEffectError('Missing branch.')
        return client.file.history(
          projectRef,
          branch,
          String(args.path),
          {
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
          },
          { signal },
        )
      }
      case 'project_export': {
        const destination = String(args.destination ?? '')
        if (!destination) throw new ToolNoEffectError('Missing destination.')
        return client.project.export(
          projectRef,
          destination,
          {
            ...(branch ? { branch } : {}),
            ...(typeof args.at === 'string' ? { at: args.at } : {}),
          },
          { signal },
        )
      }
      default:
        throw new ToolNoEffectError(`Unsupported LayerFS 2.x operation: ${action}`)
    }
  }

  async createWorkspace(
    args: Record<string, unknown>,
    context: ExecutionContext,
    register: (mount: string, context: ExecutionContext, description?: string) => Promise<{ id: string }>,
    validateWork: (key: string) => void,
    sourceBinding?: string,
  ): Promise<string> {
    const binding = sourceBinding ? parseBranchWorkspace(sourceBinding) : undefined
    if (binding && !this.catalog.hasWorkspace(sourceBinding!)) {
      throw new ToolNoEffectError('Source workspace was not minted by this resource service.')
    }
    const value = this.ready(String(binding?.resourceId ?? args.source))
    if (
      binding &&
      (binding.ownerProject !== this.projectId ||
        binding.runtimeId !== value.runtimeId ||
        binding.store !== value.store ||
        binding.project !== value.layerfsProject ||
        binding.branch !== args.source)
    ) {
      throw new ToolNoEffectError('Source resource binding mismatch.')
    }
    let service = this.workspaces.get(value.revision)
    if (!service) {
      service = new LayerFSWorkspaces({
        projectId: this.projectId,
        directory: join(this.root, 'workspace-creation', value.revision),
        identity: async () => {
          this.ready(value.revision)
          return `resource:${value.revision}`
        },
        bindingProject: async () => branchWorkspaceProjectRef({ store: value.store, project: value.layerfsProject }),
        run: (input, ctx) => this.execute(String(input.action), { ...input, resourceId: value.revision }, ctx),
        register,
        validateWork,
      })
      this.workspaces.set(value.revision, service)
    }
    return service.create({ ...args, source: binding?.branch ?? value.baselineRef }, context, sourceBinding)
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled([...this.lifecycle.values()])
    const results = await Promise.allSettled([...this.runtimes.values()].map((runtime) => runtime.close()))
    const failures = results.filter((result) => result.status === 'rejected')
    if (failures.length) {
      throw new AggregateError(
        failures.map((result) => result.reason),
        'Runtime shutdown retained unresolved resources.',
      )
    }
  }
}

const services = new Map<string, LayerFSResources>()

export function layerfsResources(
  project: string,
  home: string,
  create?: () => LayerFSResources,
): LayerFSResources {
  const key = `${resolve(home)}\0${project}`
  let service = services.get(key)
  if (!service) {
    service = create?.() ?? new LayerFSResources(project, home)
    services.set(key, service)
  }
  return service
}

export async function closeLayerFSResources(project: string, home: string): Promise<void> {
  const key = `${resolve(home)}\0${project}`
  const service = services.get(key)
  if (!service) return
  services.delete(key)
  await service.close()
}

export function existingLayerFSResources(project: string, home: string): LayerFSResources | undefined {
  return services.get(`${resolve(home)}\0${project}`)
}
