import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { BackgroundTaskManager, backgroundExecutionId } from '../../agent/background-task.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { ToolNoEffectError, ToolOutcomeUnknownError } from '../../tools/tool.ts'
import { projectDataPaths } from '../../utils/data-paths.ts'
import { writePrivateFile } from '../../utils/private-file.ts'
import { ManagedLayerFS, installationSchema, type LayerFSInstallation } from './managed.ts'
import { bootstrapPins, bootstrapScript } from './bootstrap-script.ts'
import {
  hasLayerFSHostAuthority,
  parseLayerFSApprovalReference,
  type LayerFSApprovalQuestion,
  type LayerFSApprovalReference,
} from './host-authority.ts'
import { bootstrapMacOSScript } from './bootstrap-macos.ts'

import {
  BootstrapCommandError,
  runBootstrapCommand,
  type BootstrapRun,
  type BootstrapCommand,
  type BootstrapReceipt,
} from './bootstrap-command.ts'
export { BootstrapCommandError, runBootstrapCommand } from './bootstrap-command.ts'
export type { BootstrapRun, BootstrapCommand, BootstrapReceipt } from './bootstrap-command.ts'

const diagnosticSchema = z.object({
  reason: z.enum(['exit', 'timeout', 'cancelled', 'spawn_error', 'stdin_error', 'signal']),
  timeoutMs: z.number().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  exitCode: z.number().int().nullable(),
  signal: z.string().max(40).nullable(),
  launcherExited: z.boolean(),
  launcherPid: z.number().int().positive().optional(),
  osCode: z.string().regex(/^[A-Z0-9_]{1,40}$/).optional(),
}).strict()

const probeSteps = new Set(['admitted', 'wsl_ready', 'resolve_paths'])
const distroName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)

const wslResultSchema = z.object({
  apiRoot: z.string(),
  nativeAddon: z.string(),
  cliBin: z.string(),
  daemonBin: z.string(),
  helperBin: z.string().optional(),
  linuxNode: z.string(),
  linuxBundleDir: z.string().optional(),
  defaultMachine: z.enum(['linux-host', 'docker']).default('linux-host'),
  sandboxImage: z.string().optional(),
  revision: z.literal(bootstrapPins.revision),
}).strict()

const macResultSchema = z.object({
  apiRoot: z.string(),
  nativeAddon: z.string(),
  cliBin: z.string(),
  daemonBin: z.string(),
  helperBin: z.string().optional(),
  defaultMachine: z.literal('macos-host').default('macos-host'),
  revision: z.literal(bootstrapPins.revision),
}).strict()

const journalSchema = z.object({
  version: z.literal(2),
  projectId: z.string(),
  sessionId: z.string(),
  phase: z.enum(['running', 'ready', 'blocked', 'failed', 'uncertain', 'probe_failed', 'recovered']),
  step: z.string(),
  provisioningStarted: z.boolean().optional(),
  diagnostic: diagnosticSchema.optional(),
  evidenceWriteFailed: z.boolean().optional(),
  recoveredBy: z.string().optional(),
  recoveredAt: z.string().optional(),
  platform: z.enum(['win32-wsl', 'darwin', 'linux']).optional(),
  architecture: z.enum(['arm64', 'amd64']).optional(),
  key: z.string().regex(/^[a-f0-9]{32}$/),
  distribution: distroName,
  executionId: z.string(),
  code: z.string().optional(),
  installation: installationSchema.optional(),
  approval: z.object({ sessionId: z.string(), physicalId: z.string(), requestId: z.string() }).strict(),
}).strict()

type Journal = z.infer<typeof journalSchema>
type Plan = {
  id: string
  sessionId: string
  distribution: string
  createdAt: number
  platform: 'win32-wsl' | 'darwin' | 'linux'
  architecture?: 'arm64' | 'amd64'
}

export type BootstrapApprovalVerifier = (
  question: LayerFSApprovalQuestion,
  reference: LayerFSApprovalReference,
  context: ExecutionContext,
) => Promise<boolean>

function approvalQuestion(plan: Plan): LayerFSApprovalQuestion {
  if (plan.platform === 'darwin') {
    const approve = 'Approve this macOS LayerFS 2.x bootstrap plan and native build.'
    return {
      question: `May Shadow download and build pinned LayerFS 2.x (${bootstrapPins.revision}) natively on this Mac (${plan.architecture}) for macos-host, and retain private artifacts? It will not install OS packages, require Docker, import your repository, or restart Shadow. Plan ${plan.id}.`,
      options: [approve, 'Do not provision LayerFS 2.x on this machine.'],
      defaultOption: approve,
    }
  }
  const approve = 'Approve this LayerFS 2.x bootstrap plan, downloads/build, and WSL2 linux-host worker.'
  return {
    question: `May Shadow download and build pinned LayerFS 2.x (${bootstrapPins.revision}) inside WSL2 distribution ${plan.distribution} using the pinned rust/node images, seal the Linux bundle, and run the persistent LayerFS 2.x worker for this Project? This can take several minutes and several GiB. It will not install OS packages, modify legacy v1.1 directories, or import your repository. Plan ${plan.id}.`,
    options: [approve, 'Do not provision LayerFS 2.x on this machine.'],
    defaultOption: approve,
  }
}

class BuildRefusal extends Error {
  constructor(readonly phase: 'blocked' | 'uncertain', readonly code: string) {
    super(code)
  }
}

export function assertLayerFSSetupOwner(context: ExecutionContext) {
  if (hasLayerFSHostAuthority(context)) return
  if (
    context.channel !== 'web' ||
    context.admin !== true ||
    context.isGroup ||
    context.remoteWorkdir ||
    context.tools?.executionMode !== 'session' ||
    context.tools.dynamicOwner !== context.tools ||
    context.scriptInvocation ||
    context.recoveringToolCall
  ) {
    throw new ToolNoEffectError(
      'LayerFS provisioning requires a direct durable local owner Web session, not a task, script, replay or borrowed tool context.',
    )
  }
}

function decodeInventory(value: Buffer): string {
  return (value.includes(0) ? value.toString('utf16le') : value.toString('utf8')).replace(/^\uFEFF/, '')
}

/**
 * First-run LayerFS 2.x bootstrap planner and runner.
 * Accepts no model-provided URL, script, SDK path, or image.
 */
export class LayerFSBootstrap {
  private readonly directory: string
  private readonly journalPath: string
  private plans = new Map<string, Plan>()
  private admitting = false

  constructor(
    private readonly projectId: string,
    private readonly home: string,
    private readonly background: Pick<BackgroundTaskManager, 'runPromiseTask'>,
    private readonly managed: ManagedLayerFS,
    private readonly run: BootstrapRun = runBootstrapCommand,
    private readonly platform: string = process.platform,
    private readonly arch: string = process.arch,
    private readonly verifyApproval?: BootstrapApprovalVerifier,
  ) {
    this.directory = join(projectDataPaths(home).state, 'layerfs-v2', 'bootstrap')
    this.journalPath = join(this.directory, 'bootstrap.json')
  }

  private assertProject(context: ExecutionContext) {
    if (context.projectId !== this.projectId || context.remoteWorkdir) {
      throw new ToolNoEffectError('LayerFS bootstrap is bound to the owning local Project; no remote fallback.')
    }
    context.signal.throwIfAborted()
  }

  private async journal(): Promise<Journal | undefined> {
    try {
      const parsed = journalSchema.parse(JSON.parse(await readFile(this.journalPath, 'utf8')))
      if (parsed.projectId !== this.projectId) throw new Error('foreign Project')
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new ToolOutcomeUnknownError(
        'LayerFS 2.x bootstrap journal is invalid or unreadable; inspect retained state before provisioning.',
      )
    }
  }

  private save(value: Journal) {
    writePrivateFile(this.journalPath, JSON.stringify(value, null, 2))
  }

  private async archive(value: Journal) {
    const directory = join(this.directory, 'history')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, `${value.key}-${value.phase}.json`)
    const text = JSON.stringify(value)
    try {
      await writeFile(path, text, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || (await readFile(path, 'utf8')) !== text) {
        throw new ToolNoEffectError(
          'Previous bootstrap evidence could not be archived safely; recovery/admission was refused.',
        )
      }
    }
  }

  async status(context: ExecutionContext) {
    this.assertProject(context)
    const journal = await this.journal()
    return journal
      ? {
          phase: journal.phase,
          step: journal.step,
          executionId: journal.executionId,
          code: journal.code,
          distribution: journal.distribution,
          platform: journal.platform,
          lastBootstrapReady: journal.phase === 'ready',
          diagnostic: journal.diagnostic,
          provisioningStarted: journal.provisioningStarted,
          evidenceWriteFailed: journal.evidenceWriteFailed,
          recovery: 'Inspect retained resources; do not replay unknown provisioning.',
        }
      : {
          phase: 'not_started',
          legacyV1Detected: this.managed.hasLegacyV1Installation(),
          next: 'bootstrap_plan',
        }
  }

  async plan(context: ExecutionContext, selected?: unknown) {
    this.assertProject(context)
    assertLayerFSSetupOwner(context)
    if (
      !(this.platform === 'win32' && this.arch === 'x64') &&
      !(this.platform === 'darwin' && ['arm64', 'x64'].includes(this.arch)) &&
      !(this.platform === 'linux' && ['x64', 'arm64'].includes(this.arch))
    ) {
      return {
        status: 'blocked',
        code: 'UNSUPPORTED_PLATFORM',
        message: 'Automated LayerFS 2.x bootstrap targets Windows x64/WSL2, macOS arm64/x64, and Linux x64/arm64.',
      }
    }
    if (await this.managed.configured()) return { status: 'configured', next: 'runtime_start' }
    const previous = await this.journal()
    if (previous && !['blocked', 'recovered'].includes(previous.phase)) {
      return { status: 'existing_attempt', ...(await this.status(context)) }
    }

    if (this.platform === 'darwin') return this.macPlan(context, selected)

    const inventory = await this.run({ file: 'wsl.exe', args: ['--list', '--quiet'], timeoutMs: 10_000 }, context.signal)
    if (inventory.code !== 0) {
      return {
        status: 'blocked',
        code: 'WSL_UNAVAILABLE',
        message: 'WSL inventory is unavailable; no system setting was changed.',
      }
    }
    const candidates = [
      ...new Set(
        decodeInventory(inventory.stdout)
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => distroName.safeParse(s).success && !/^docker-desktop(?:-data)?$/i.test(s)),
      ),
    ].sort()
    if (selected !== undefined && (typeof selected !== 'string' || !candidates.includes(selected))) {
      throw new ToolNoEffectError('Choose a distribution returned by bootstrap_plan; Docker Desktop internal distributions are refused.')
    }
    if (!selected && candidates.length !== 1) {
      return {
        status: candidates.length ? 'needs_selection' : 'blocked',
        code: candidates.length ? 'SELECT_DISTRIBUTION' : 'WSL_DISTRIBUTION_REQUIRED',
        distributions: candidates,
        message: candidates.length
          ? 'Choose the WSL2 Linux distribution (Ubuntu 24.04+ / glibc >= 2.39 recommended).'
          : 'No eligible WSL2 Linux distribution was found.',
      }
    }

    const distribution = String(selected ?? candidates[0])
    const plan: Plan = {
      id: randomBytes(16).toString('hex'),
      sessionId: context.sessionId,
      distribution,
      createdAt: Date.now(),
      platform: 'win32-wsl',
    }
    for (const [id, prior] of this.plans) {
      if (prior.sessionId === context.sessionId || Date.now() - prior.createdAt > 15 * 60_000) this.plans.delete(id)
    }
    this.plans.set(plan.id, plan)
    const question = approvalQuestion(plan)
    return {
      status: 'needs_approval',
      plan: plan.id,
      platform: 'win32-wsl',
      distribution,
      defaultMachine: 'linux-host',
      revision: bootstrapPins.revision,
      approvalRequest: {
        kind: 'decision',
        question: question.question,
        options: question.options,
        default_option: question.defaultOption,
      },
      source: bootstrapPins.repository,
      images: [bootstrapPins.buildImage, bootstrapPins.runtimeImage],
      requirements: [
        'WSL2 Linux kernel >= 5.14, glibc >= 2.39 (Ubuntu 24.04+), cgroup v2 (cgroup.kill), /dev/fuse, local ext4/xfs/btrfs.',
        'Python >= 3.9, git, and Docker Engine inside WSL2 for tools/worktree.py and tools/linux_bundle.py.',
      ],
      next: 'Call ask with approvalRequest, then invoke layerfs_bootstrap with plan, approval, and approved/allowRootWorker/allowDownloads true.',
    }
  }

  private async macPlan(context: ExecutionContext, selected?: unknown) {
    if (selected !== undefined) throw new ToolNoEffectError('macOS uses native macos-host, not a WSL distribution.')
    const architecture = this.arch === 'arm64' ? ('arm64' as const) : ('amd64' as const)
    const plan: Plan = {
      id: randomBytes(16).toString('hex'),
      sessionId: context.sessionId,
      distribution: 'macos',
      createdAt: Date.now(),
      platform: 'darwin',
      architecture,
    }
    for (const [id, prior] of this.plans) {
      if (prior.sessionId === context.sessionId || Date.now() - prior.createdAt > 15 * 60_000) this.plans.delete(id)
    }
    this.plans.set(plan.id, plan)
    const question = approvalQuestion(plan)
    return {
      status: 'needs_approval',
      plan: plan.id,
      platform: 'darwin',
      defaultMachine: 'macos-host',
      architecture,
      revision: bootstrapPins.revision,
      approvalRequest: {
        kind: 'decision',
        question: question.question,
        options: question.options,
        default_option: question.defaultOption,
      },
      source: bootstrapPins.repository,
      requirements: ['git, python3 >= 3.9, cargo/rustc >= 1.85.1 (zero Docker/VM required for macos-host).'],
      next: 'Call ask with approvalRequest, then invoke layerfs_bootstrap with plan, approval, and approved/allowRootWorker/allowDownloads true.',
    }
  }

  async start(args: Record<string, unknown>, context: ExecutionContext) {
    this.assertProject(context)
    assertLayerFSSetupOwner(context)
    if (args.approved !== true || args.allowRootWorker !== true || args.allowDownloads !== true) {
      throw new ToolNoEffectError(
        'Bootstrap requires explicit approval of the plan, downloads/build, and worker execution; no provisioning was started.',
      )
    }
    const plan = typeof args.plan === 'string' ? this.plans.get(args.plan) : undefined
    if (!plan || plan.sessionId !== context.sessionId || Date.now() - plan.createdAt > 15 * 60_000) {
      throw new ToolNoEffectError('Bootstrap plan is missing, expired or belongs to another session. Obtain a fresh plan and approval.')
    }
    let reference: LayerFSApprovalReference
    try {
      reference = parseLayerFSApprovalReference(args.approval)
    } catch {
      throw new ToolNoEffectError('Bootstrap requires the recorded owner decision reference from ask.')
    }
    if (
      !this.verifyApproval ||
      reference.sessionId !== context.sessionId ||
      !(await this.verifyApproval(approvalQuestion(plan), reference, context))
    ) {
      throw new ToolNoEffectError('The recorded decision does not approve this exact bootstrap plan.')
    }
    context.signal.throwIfAborted()
    if (this.admitting) {
      throw new ToolNoEffectError('A LayerFS bootstrap is already being admitted; inspect bootstrap_status.')
    }
    const lease = this.managed.acquireSetup()
    let retained = false
    this.admitting = true
    try {
      const previous = await this.journal()
      if ((previous && !['blocked', 'recovered'].includes(previous.phase)) || (await this.managed.configured())) {
        throw new ToolNoEffectError('LayerFS 2.x already has an installation or bootstrap attempt; do not replay provisioning.')
      }
      if (previous) await this.archive(previous)
      await mkdir(this.directory, { recursive: true, mode: 0o700 })

      const controller = new AbortController()
      const execution = Promise.withResolvers<string>()
      const key = randomBytes(16).toString('hex')
      const state: Journal = {
        version: 2,
        projectId: this.projectId,
        sessionId: context.sessionId,
        phase: 'running',
        step: 'admitted',
        provisioningStarted: false,
        key,
        distribution: plan.distribution,
        platform: plan.platform,
        ...(plan.architecture ? { architecture: plan.architecture } : {}),
        executionId: '',
        approval: reference,
      }

      const taskId = this.background.runPromiseTask(
        {
          kind: 'tool',
          title: 'LayerFS 2.x approved bootstrap',
          sessionId: context.sessionId,
          inputId: context.messageId,
          onCancel: async () => {
            controller.abort(new Error('LayerFS bootstrap cancelled'))
            await execution.promise
            throw new Error('LayerFS bootstrap already completed; artifacts remain.')
          },
          observe: () =>
            JSON.stringify({ phase: state.phase, step: state.step, code: state.code, distribution: state.distribution }),
          callback: {
            sessionId: context.sessionId,
            replyTo: { channel: context.channel, chatId: context.chatId },
            isGroup: false,
            senderName: 'LayerFS 2.x setup',
            contentPrefix: 'LayerFS 2.x bootstrap completed.',
          },
        },
        execution.promise,
      )
      state.executionId = backgroundExecutionId(taskId)
      try {
        this.save(state)
      } catch (error) {
        execution.reject(new Error('LayerFS bootstrap admission could not be saved; no provisioning started.'))
        throw error
      }
      this.plans.delete(plan.id)
      void this.build(state, controller.signal).then(
        (result) => {
          lease.release()
          execution.resolve(result)
        },
        (error) => {
          lease.release()
          execution.reject(error)
        },
      )
      retained = true
      return {
        status: 'running',
        executionId: state.executionId,
        next: 'Wait for the background completion event; bootstrap_status/v:bg are for inspection.',
      }
    } finally {
      this.admitting = false
      if (!retained) lease.release()
    }
  }

  async recover(context: ExecutionContext) {
    this.assertProject(context)
    assertLayerFSSetupOwner(context)
    const current = await this.journal()
    if (!current || current.phase !== 'probe_failed') {
      throw new ToolNoEffectError('bootstrap_recover only applies to probe_failed attempts where provisioning never started.')
    }
    const recovered: Journal = {
      ...current,
      phase: 'recovered',
      recoveredBy: context.sessionId,
      recoveredAt: new Date().toISOString(),
    }
    this.save(recovered)
    return { phase: 'recovered', next: 'bootstrap_plan' }
  }

  private async build(state: Journal, signal: AbortSignal): Promise<string> {
    const staging = join(this.directory, state.key)
    const step = (value: string) => {
      state.step = value
      delete state.diagnostic
      this.save(state)
    }
    const runStep = async (name: string, command: BootstrapCommand): Promise<BootstrapReceipt> => {
      signal.throwIfAborted()
      step(name)
      const log = (stdout: Buffer, stderr: Buffer) =>
        writePrivateFile(
          join(staging, `${name}.log`),
          JSON.stringify({
            command: { file: command.file, args: command.args, hasInput: command.input !== undefined },
            diagnostic: state.diagnostic,
            stdout: decodeInventory(stdout),
            stderr: decodeInventory(stderr),
          }),
        )
      try {
        const result = await this.run(command, signal)
        state.diagnostic = result.diagnostic
        try {
          log(result.stdout, result.stderr)
        } catch {
          state.evidenceWriteFailed = true
        }
        return result
      } catch (error) {
        if (error instanceof BootstrapCommandError) {
          state.diagnostic = error.diagnostic
          try {
            log(error.stdout, error.stderr)
          } catch {
            state.evidenceWriteFailed = true
          }
        }
        throw error
      }
    }

    try {
      signal.throwIfAborted()
      await mkdir(staging, { recursive: true, mode: 0o700 })
      let built: BootstrapReceipt

      if (state.platform === 'darwin') {
        state.provisioningStarted = true
        built = await runStep('source_build', {
          file: '/bin/bash',
          args: ['-s', '--', state.key, bootstrapPins.revision, join(this.directory, 'macos-installs'), bootstrapPins.repository],
          input: bootstrapMacOSScript,
          timeoutMs: 60 * 60_000,
        })
      } else {
        const prefix = ['--distribution', state.distribution, '--user', 'root', '--exec']
        const ready = await runStep('wsl_ready', { file: 'wsl.exe', args: [...prefix, '/bin/true'], timeoutMs: 120_000 })
        if (ready.code !== 0) throw new Error('WSL_READY_EXIT_NONZERO')
        signal.throwIfAborted()
        state.provisioningStarted = true
        built = await runStep('source_build', {
          file: 'wsl.exe',
          args: [
            ...prefix,
            'bash',
            '-s',
            '--',
            state.key,
            bootstrapPins.revision,
            bootstrapPins.buildImage,
            bootstrapPins.runtimeImage,
            bootstrapPins.sandboxImage,
            bootstrapPins.repository,
          ],
          input: bootstrapScript,
          timeoutMs: 60 * 60_000,
        })
      }

      const lines = built.stdout.toString('utf8').split(/\r?\n/)
      if (built.code !== 0) {
        const blocked = lines.find((line) => line.startsWith('SHADOW_LAYERFS_BOOTSTRAP_BLOCKED '))
        if (blocked) {
          throw new BuildRefusal('blocked', blocked.slice('SHADOW_LAYERFS_BOOTSTRAP_BLOCKED '.length).trim())
        }
        throw new ToolOutcomeUnknownError(
          'LayerFS 2.x source build failed without a trusted phase receipt; inspect retained logs.',
        )
      }

      const receipts = lines.filter((line) => line.startsWith('SHADOW_LAYERFS_BOOTSTRAP_RESULT '))
      if (receipts.length !== 1) {
        throw new ToolOutcomeUnknownError('LayerFS 2.x build completed without a single installation receipt.')
      }
      const rawJson = JSON.parse(receipts[0]!.slice('SHADOW_LAYERFS_BOOTSTRAP_RESULT '.length))

      let installation: LayerFSInstallation
      if (state.platform === 'darwin') {
        const parsed = macResultSchema.parse(rawJson)
        installation = installationSchema.parse({
          version: 2,
          platform: 'darwin',
          ...parsed,
        })
      } else {
        const parsed = wslResultSchema.parse(rawJson)
        installation = installationSchema.parse({
          version: 2,
          platform: 'win32-wsl',
          distribution: state.distribution,
          wslUser: 'root',
          ...parsed,
        })
      }

      state.installation = installation
      step('connect_worker')
      const status = await this.managed.setup(installation, signal)
      if (!status.ready) throw new Error('RUNTIME_NOT_READY')
      state.phase = 'ready'
      state.step = 'complete'
      this.save(state)
      return JSON.stringify({
        status: 'ready',
        runtime: status,
        sourceRevision: bootstrapPins.revision,
        evidenceWriteFailed: state.evidenceWriteFailed,
      })
    } catch (error) {
      const unknown = error instanceof ToolOutcomeUnknownError || signal.aborted
      const probe = state.provisioningStarted === false && probeSteps.has(state.step)
      state.phase = probe ? 'probe_failed' : unknown ? 'uncertain' : error instanceof BuildRefusal ? error.phase : 'failed'
      state.code =
        error instanceof BootstrapCommandError
          ? `${state.step.toUpperCase()}_${error.diagnostic.reason.toUpperCase()}`
          : unknown
            ? 'OUTCOME_UNKNOWN'
            : error instanceof BuildRefusal
              ? error.code
              : 'BOOTSTRAP_FAILED'
      this.save(state)
      throw new Error(
        `LayerFS 2.x bootstrap ${state.phase} at ${state.step} (${state.code}). Retained artifacts were not deleted.`,
      )
    }
  }
}
