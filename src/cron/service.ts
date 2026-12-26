import type { WorkflowRuntime } from '../workflows/runtime.ts'
import { ScheduleExecutionFailure, type Run } from '../workflows/contracts.ts'
import type { HandlerResult, ScheduleActivityIndex } from './schedule-activity.ts'
import { canonical } from '../workflows/json.ts'
import { isReasoningEffort, type ReasoningEffort } from '../agent/llm-config.ts'
import { intervalRuns, startTimer, timing, validateSchedule, validTimingFields, type ScheduledTimer, type SchedulePreview } from './timing.ts'
import { WORK_DISPATCH_DEFAULT_KEY, WORK_DISPATCH_ID, workDispatchConfigSchema, type WorkDispatchConfig } from './work-dispatch-contract.ts'
import { BotWakeSchema, type BotWake } from '../bots/host-contract.ts'
import { mkdir } from 'node:fs/promises'
import { writePrivateFile } from '../utils/private-file.ts'
import { readFileIfExists, workspacePath } from '../utils/paths.ts'
import { getProjectScope, type ProjectScope } from '../projects/scope.ts'
import { LEARNING_AUTOMATIONS, isAutomationAttention, type AutomationAttention, type CronContextMode } from './contracts.ts'
import { parseWorkdirRef, type WorkdirRefV2 } from '../sessions/locality.ts'
import { validateOwnership } from '../projects/ownership.ts'
import { normalizeInitiativeMetadata, parseInitiativeId } from '../sessions/initiative-metadata.ts'
import {
  isCronEventPayload,
  isCronEventTarget,
  type CronEventPayload,
  type CronEventTarget,
} from './events.ts'

import { scheduleDelivery, supportsScheduleAttention } from './delivery.ts'
import type { WorkRecord } from '../initiatives/work-contract.ts'
import { dispatchRelevant, WorkDispatchEvents, type WorkDispatchTrigger } from './work-dispatch-events.ts'
import { REFLECTION_DIARY_ID, WORK_DISPATCH_AUTOMATION } from './defaults.ts'
import { isResultNotification, type ResultNotification } from './result-notifications.ts'

const workFallbackMigration = 'work-dispatch-event-fallback-v1'

const reflectionOptIn = 'context-reflection-explicit-opt-in-v1'
function retired(id: string): boolean {
  return id === REFLECTION_DIARY_ID || id === LEARNING_AUTOMATIONS.reflector.id
}

const JOBS_FILE = '.cron/jobs.json'

export interface CronJobDef {
  /** Trusted program action, dispatched before any agent/model path. */
  program?: WorkDispatchConfig
  /** Host-created binding-scoped Bot wake. Never dispatched as a generic cron event. */
  botWake?: BotWake
  /** Host-configured tool/budget ceiling for fresh agent executions. */
  executionLimits?: { allowedTools: string[]; inferenceRequests: number; toolCalls: number; argumentBytes: number }
  name?: string
  session?: CronContextMode
  agentType?: string
  source?: 'cron' | 'learning'
  enabled?: boolean
  originSessionId?: string
  ownerProjectId?: string
  independent?: boolean
  timeoutMs?: number
  maxInferenceRequests?: number
  maxToolCalls?: number
  notification?: ResultNotification
  attention?: AutomationAttention
  folderId?: string
  initiativeId?: string
  workspaceRoot?: string
  workdir?: WorkdirRefV2
  schedule: string
  timezone?: string
  /** ISO origin for elapsed user intervals. Absent on legacy UTC field-step schedules. */
  intervalAnchor?: string
  model?: string
  reasoningEffort?: ReasoningEffort
  task?: string
  target?: CronEventTarget
  event?: CronEventPayload
  deleteAfterRun?: boolean
}

export interface CronJob extends CronJobDef {
  id: string
  createdAt: string
}

type ScheduleOutput = Pick<NonNullable<Run['output']>, 'sessionId' | 'execution' | 'notification'>

export interface CronJobHandler {
  (job: CronJob, signal: AbortSignal, context?: { trial: boolean; scheduledTick?: true }): Promise<void | ScheduleOutput>
}

function isCronJob(value: unknown): value is CronJob {
  if (!value || typeof value !== 'object') return false
  if (!('id' in value) || typeof value.id !== 'string' || !value.id) return false
  if (!('schedule' in value) || typeof value.schedule !== 'string' || !value.schedule) return false
  if (!('createdAt' in value) || typeof value.createdAt !== 'string') return false
  if ('task' in value && value.task !== undefined && typeof value.task !== 'string') return false
  if ('deleteAfterRun' in value && value.deleteAfterRun !== undefined && typeof value.deleteAfterRun !== 'boolean') return false
  if ('isolated' in value) return false
  if ('target' in value && value.target !== undefined && !isCronEventTarget(value.target)) return false
  if ('event' in value && value.event !== undefined && !isCronEventPayload(value.event)) return false
  const v = value as Record<string, unknown>
  if (!validTimingFields(value as CronJobDef)) return false
  if (v.ownerProjectId !== undefined && (typeof v.ownerProjectId !== 'string' || !v.ownerProjectId.trim() || !v.originSessionId)) return false
  if (v.independent !== undefined && (v.independent !== true || !v.ownerProjectId || v.workspaceRoot !== undefined)) return false
  if (v.attention !== undefined && (!supportsScheduleAttention(v) || !isAutomationAttention(v.attention))) return false
  if (v.notification !== undefined && (!isResultNotification(v.notification) || !v.originSessionId)) return false
  for (const key of ['timeoutMs', 'maxInferenceRequests', 'maxToolCalls']) {
    const n = v[key]
    if (n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 2147483647)) return false
  }
  if (['timeoutMs', 'maxInferenceRequests', 'maxToolCalls', 'notification', 'independent'].some(k => v[k] !== undefined)
    && (v.session !== 'fresh' || v.source === 'learning' || v.program || v.botWake || v.executionLimits)) return false
  if (v.intervalAnchor !== undefined && (v.program !== undefined || v.botWake !== undefined || v.source === 'learning')) return false
  if (v.model !== undefined && (typeof v.model !== 'string' || !v.model.trim())) return false
  if (v.reasoningEffort !== undefined && !isReasoningEffort(v.reasoningEffort)) return false
  if ((v.model !== undefined || v.reasoningEffort !== undefined) && v.session !== 'fresh') return false
  if (v.program !== undefined) {
    const parsed = workDispatchConfigSchema.safeParse(v.program)
    if (!parsed.success || v.id !== WORK_DISPATCH_ID || v.session !== 'fresh' || v.source !== 'cron'
      || v.botWake !== undefined || v.executionLimits !== undefined || v.target !== undefined || v.event !== undefined) return false
    v.program = parsed.data
  }
  if (v.botWake !== undefined) {
    const parsed = BotWakeSchema.safeParse(v.botWake)
    if (!parsed.success || v.session !== 'existing' || !isCronEventTarget(v.target) || v.target.sessionId !== parsed.data.sessionId || v.schedule !== `every ${parsed.data.intervalMinutes}m`) return false
  }
  if (v.executionLimits !== undefined) {
    const limits = v.executionLimits as CronJobDef['executionLimits']
    if (!limits || typeof limits !== 'object' || !Array.isArray(limits.allowedTools) ||
      limits.allowedTools.some(name => typeof name !== 'string' || !name) ||
      ![limits.inferenceRequests, limits.toolCalls, limits.argumentBytes].every(n => Number.isSafeInteger(n) && n > 0) ||
      Object.keys(limits).some(key => !['allowedTools', 'inferenceRequests', 'toolCalls', 'argumentBytes'].includes(key)) ||
      v.session !== 'fresh') return false
  }
  parseInitiativeId(v)
  if (v.session !== undefined && v.session !== 'existing' && v.session !== 'fresh') return false
  if (v.session === 'fresh' ? v.target !== undefined : !isCronEventTarget(v.target)) return false
  if (v.source !== undefined && v.source !== 'cron' && v.source !== 'learning') return false
  if (v.enabled !== undefined && typeof v.enabled !== 'boolean') return false
  for (const field of ['name', 'agentType', 'originSessionId', 'folderId', 'initiativeId', 'workspaceRoot']) {
    if (v[field] !== undefined && (typeof v[field] !== 'string' || !v[field])) return false
  }
  if (v.workdir !== undefined) {
    const workdir = parseWorkdirRef(v.workdir)
    if (!workdir) return false
    v.workdir = workdir
  }
  return true
}

/** Pure persisted reader, also used by startup ownership scanning without starting timers. */
export function parseStoredCronJobs(store: unknown, projectId?: string): { jobs: CronJob[]; initializedDefaults: string[] } {
  if (Array.isArray(store)) throw new TypeError('Legacy cron schedules are not converted or executed; recreate them with standard cron weekdays')
  if (!store || typeof store !== 'object' || !('version' in store) || store.version !== 1 ||
    !('jobs' in store) || !Array.isArray(store.jobs)) throw new TypeError('Expected { version: 1, jobs: [...] } cron storage')
  if (!('ownershipVersion' in store) || store.ownershipVersion !== 2) throw new TypeError('Unsupported cron ownership version')
  const defaults = 'initializedDefaults' in store ? store.initializedDefaults : []
  if (!Array.isArray(defaults) || defaults.some(key => typeof key !== 'string' || !key)) throw new TypeError('Invalid automation defaults')
  const ids = new Set<string>()
  const jobs = store.jobs.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Invalid cron job')
    const { ownershipVersion: _, projectId: owner, ...job } = normalizeInitiativeMetadata(validateOwnership({
      ...raw, projectId: raw.projectId === undefined ? projectId : raw.projectId, ownershipVersion: store.ownershipVersion,
    }))
    if (owner !== undefined && owner !== projectId) throw new TypeError('Cron job belongs to another project')
    if (!isCronJob(job) || ids.has(job.id)) throw new TypeError('Invalid or duplicate cron job')
    if (projectId && job.ownerProjectId && job.ownerProjectId !== projectId) throw new TypeError('Schedule owner belongs to another project')
    ids.add(job.id)
    return job
  })
  return { jobs, initializedDefaults: defaults as string[] }
}

export function cronContextMode(job: CronJobDef): CronContextMode {
  return job.session ?? 'existing'
}

/**
 * Persistent cron service backed by Node.js timers.
 *
 * Supports:
 * - Cron expressions (e.g., "0 9 * * *") — interpreted as local time in the
 *   configured timezone, including daylight-saving transitions.
 * - Interval shorthand — elapsed from intervalAnchor, or UTC field steps for legacy jobs.
 * - One-time schedules (`deleteAfterRun: true`)
 *
 * Source definitions are Project-local; the host attaches the shared Workflow
 * executor as a required constructor dependency. No standalone action fallback exists.
 *
 */
export class CronService {
  private jobs = new Map<string, CronJob>()
  // Round-trip legacy rows without giving them live schedule authority.
  private retiredJobs: CronJob[] = []
  private scheduledJobs = new Map<string, ScheduledTimer>()
  private jobsPath: string
  private handler: CronJobHandler | null = null
  private activity?: ScheduleActivityIndex
  setActivityIndex(index: ScheduleActivityIndex): void { this.activity = index }
  private onJobRemovedCb: ((jobId: string) => void) | null = null
  private timezone: string
  private stopped = false
  private lifecycleGeneration = 0
  private running = new Map<Promise<void>, AbortController>()
  private persistenceTail: Promise<void> = Promise.resolve()
  private persistenceError: unknown
  private managed = new Map<string, { job: CronJob; handler: CronJobHandler; intervalMs: number; nextAt?: number }>()
  private maintenance = new Map<string, { intervalMs: number; handler: (signal: AbortSignal) => Promise<void> }>()
  private intervals = new Map<string, ReturnType<typeof setInterval>>()
  private executing = new Map<string, Promise<void>>()
  private executingSessionJobs = new Map<string, CronJob>()
  private onChanged?: (reason: 'inventory' | 'execution') => void
  private initializedDefaults = new Set<string>()
  private readonly workEvents = new WorkDispatchEvents(() => this.executing.has(WORK_DISPATCH_ID), () => {
    void this.runAutomaticWork('event').catch(error => console.error('[cron] Work event failed', error))
  })

  private idleFallback?: { check: () => boolean; since: string; skipped: number; lastFull?: number }

  /** Do not rewrite an explicit or ambiguous legacy schedule. Check eligibility
   * at every tick, but avoid an empty durable Workflow on a busy timer. */
  setWorkIdleCheck(check: () => boolean): void {
    this.idleFallback = { check, since: new Date().toISOString(), skipped: 0 }
  }
  workIdleStatus() {
    const state = this.idleFallback
    return state && { since: state.since, skipped: state.skipped, maxIntervalMs: 600_000 }
  }
  private skipIdleFallback(): boolean {
    const state = this.idleFallback
    if (!state) return false
    const now = Date.now()
    if (state.lastFull === undefined || now < state.lastFull || now - state.lastFull >= 600_000) return false
    try {
      if (!state.check()) return false
    } catch { return false } // Unknown is not idle; preserve the normal validation path.
    state.skipped++
    return true
  }

  clearWorkEvents(): void { this.workEvents.clear() }

  notifyWorkDispatch(record: WorkRecord, previous?: WorkRecord): void {
    const job = this.jobs.get(WORK_DISPATCH_ID)
    if (!this.stopped && job?.program && job.enabled !== false && dispatchRelevant(record, previous)) this.workEvents.request()
  }

  runAutomaticWork(trigger: 'event' | 'startup'): Promise<void> {
    const job = this.jobs.get(WORK_DISPATCH_ID)
    if (this.stopped || !job?.program || job.enabled === false) return Promise.resolve()
    const run = () => this.runJob(job, undefined, trigger)
    return this.scope ? this.scope.run(run) : run()
  }

  constructor(
    private workspace: string,
    private workflows: WorkflowRuntime,
    timezone = 'UTC',
    private scope: ProjectScope | undefined = getProjectScope(),
  ) {
    this.jobsPath = workspacePath(workspace, JOBS_FILE)
    this.timezone = timezone
    this.bindWorkflow()
  }

  setHandler(handler: CronJobHandler): void {
    this.handler = handler
  }

  setOnChanged(callback: (reason: 'inventory' | 'execution') => void): void { this.onChanged = callback }

  /** Legacy pause is a veto until the owner explicitly enables context reflection.
   * Never mutate or resume the original schedules (including queued snapshots). */
  legacyReflectionPaused(): boolean {
    if (this.initializedDefaults.has(reflectionOptIn)) return false
    const id = LEARNING_AUTOMATIONS.reflector.id
    const flow = this.workflows.inspectDefinition(`schedule:${id}`)
    const node = flow?.nodes[0]
    return this.retiredJobs.some(job => job.id === id && job.enabled === false)
      || flow?.enabled === false || !!(node?.kind === 'schedule-action' && isCronJob(node.job) && node.job.enabled === false)
  }

  async acknowledgeReflectionPause(): Promise<void> {
    if (!this.legacyReflectionPaused()) return
    if (this.stopped) throw new Error('CronService is stopped')
    await this.saveJobs(true)
    this.onChanged?.('inventory')
  }

  /** Config-owned jobs are reconstructed once per runtime, never duplicated in jobs.json. */
  registerManagedJob(id: string, def: CronJobDef, intervalMs: number, handler: CronJobHandler): void {
    if (retired(id)) throw new Error('Retired cron job')
    if (this.stopped) throw new Error('CronService is stopped')
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) throw new TypeError('Invalid job interval')
    const job = { ...structuredClone(def), id, createdAt: this.managed.get(id)?.job.createdAt ?? new Date().toISOString() }
    if (!isCronJob(job) || job.attention !== undefined || this.jobs.has(id) || this.maintenance.has(id)) throw new TypeError('Invalid managed cron job')
    const previous = this.managed.get(id)
    this.managed.set(id, { job, intervalMs, handler, nextAt: previous?.nextAt })
    this.syncWorkflow(job)
    if (!previous || previous.intervalMs !== intervalMs || previous.job.enabled !== job.enabled) this.scheduleManaged(id)
    this.onChanged?.('inventory')
  }

  unregisterManagedJob(id: string): void {
    clearInterval(this.intervals.get(id))
    this.intervals.delete(id)
    if (this.managed.delete(id)) this.onChanged?.('inventory')
  }

  private scheduleManaged(id: string): void {
    const managed = this.managed.get(id)!
    this.scheduleInterval(id, managed.intervalMs, managed.job.enabled !== false)
  }

  /** Code-owned, non-agent work uses the same scoped execution and shutdown lifecycle. */
  registerMaintenanceJob(id: string, intervalMs: number, handler: (signal: AbortSignal) => Promise<void>): void {
    if (retired(id)) throw new Error('Retired cron job')
    if (this.stopped) throw new Error('CronService is stopped')
    if (!id || this.jobs.has(id) || this.managed.has(id) || this.maintenance.has(id)) throw new TypeError('Invalid maintenance job ID')
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) throw new TypeError('Invalid job interval')
    this.maintenance.set(id, { intervalMs, handler })
    this.scheduleInterval(id, intervalMs, true)
  }

  async unregisterMaintenanceJob(id: string): Promise<void> {
    if (!this.maintenance.has(id)) return
    clearInterval(this.intervals.get(id))
    this.intervals.delete(id)
    this.maintenance.delete(id)
    const pending = this.executing.get(id)
    if (pending) {
      this.running.get(pending)?.abort(new Error('Maintenance job stopped'))
      await Promise.allSettled([pending])
    }
  }

  private scheduleInterval(id: string, intervalMs: number, enabled: boolean): void {
    clearInterval(this.intervals.get(id))
    this.intervals.delete(id)
    const managed = this.managed.get(id)
    if (managed) managed.nextAt = enabled ? Date.now() + intervalMs : undefined
    if (enabled) this.intervals.set(id, setInterval(() => {
      const current = this.managed.get(id)
      if (current) current.nextAt = Date.now() + intervalMs
      void this.runNow(id).catch(error => console.error('[cron]', error))
    }, intervalMs))
  }

  /** An admitted one-shot may finish after an edit; it can only retire its own configuration. */
  private isCurrentJob(raw: CronJob): boolean {
    if (this.stopped || retired(raw.id)) return false
    const managed = this.managed.get(raw.id)
    const live = managed?.job ?? this.jobs.get(raw.id)
    if (!live) return false
    // LearningService owns these timers. A retune changes future admissions, not
    // the authority of an already admitted check. Keep the old snapshot intact.
    const priorInterval = /^every ([1-9]\d{0,9})ms$/.exec(raw.schedule)
    const learningRetune = managed && live.source === 'learning' && live.session === 'fresh'
      && Object.values(LEARNING_AUTOMATIONS).some(job => job.id === live.id && job.agentType === live.agentType)
      && live.schedule === `every ${managed.intervalMs}ms` && priorInterval && Number(priorInterval[1]) <= 2_147_483_647
    // Disabling controls future ticks; it does not revoke an already admitted run.
    const config = ({ enabled: _enabled, ...rest }: CronJob) => {
      // Managed source registration time changes across process starts, not its identity/config.
      const value = JSON.parse(JSON.stringify(rest))
      if (managed) delete value.createdAt
      if (learningRetune) {
        delete value.schedule
        // The display rename must not strand previously admitted Dreaming checks.
        if (raw.id === LEARNING_AUTOMATIONS.encapsulator.id && value.name === 'Encapsulation') value.name = LEARNING_AUTOMATIONS.encapsulator.name
      }
      return value
    }
    return canonical(config(live)) === canonical(config(raw))
  }

  /** Schedule is an input adapter; only the Project host installs the action implementation. */
  private bindWorkflow(): void {
    const workflows = this.workflows
    if (this.scope && this.scope.projectId !== workflows.projectId) throw new Error('Schedule and Workflow must belong to the same Project')
    workflows.bindSchedule({
      current: raw => isCronJob(raw) && this.isCurrentJob(raw),
      status: id => {
        const preview = this.schedulePreview(id)
        return { timingKind: preview.kind, timezone: preview.timezone, nextAt: preview.nextRuns.length ? Date.parse(preview.nextRuns[0]) : undefined }
      },
      execute: async (raw, signal, { data }) => {
        // Read the durable observation, including on explicit Workflow retries after restart.
        const trial = !!data && typeof data === 'object' && 'trigger' in data && data.trigger === 'trial'
        if (!isCronJob(raw) || retired(raw.id) || !scheduleDelivery(raw)) throw new Error('Invalid schedule delivery')
        const handler = this.managed.get(raw.id)?.handler ?? this.handler
        if (!handler) throw new Error('Schedule handler unavailable')
        const execute = async () => {
          let output: void | ScheduleOutput
          const invoke = async (abort: AbortSignal) => {
            let result: HandlerResult = 'failed'
            try {
              const started = Date.now()
              const timer = !!data && typeof data === 'object' && 'trigger' in data && data.trigger === 'timer'
              output = await handler(raw, abort, { trial, ...(timer && { scheduledTick: true as const }) })
              if (raw.program && this.idleFallback && !trial && !abort.aborted && this.isCurrentJob(raw)) {
                this.idleFallback.lastFull = started
              }
              const status = output?.execution
              result = status === 'delivered' || status === 'buffered' ? status : 'returned'
            } catch (error) {
              if (abort.aborted || (error instanceof ScheduleExecutionFailure && error.output.execution === 'cancelled')) result = 'cancelled'
              throw error
            } finally {
              const source = raw.program && data && typeof data === 'object' && 'trigger' in data ? data.trigger : undefined
              this.activity?.record(raw.id, result, source === 'event' || source === 'fallback' || source === 'startup' ? source : undefined)
            }
          }
          if (this.executing.has(raw.id)) await invoke(signal)
          // Recovered/retried Workflow runs still participate in cron cancellation/projection.
          else await this.runOwned(raw.id, invoke, signal, raw)
          if (!trial && raw.deleteAfterRun && this.isCurrentJob(raw)) { this.removeJob(raw.id); await this.flush() }
          return output!
        }
        return await (this.scope ? this.scope.run(execute) : execute())
      },
    })
  }

  /** Manual and timer admissions share overlap protection, scope, abort and cleanup. */
  runNow(id: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const maintenance = this.maintenance.get(id)
    if (maintenance) {
      const run = () => this.runOwned(id, abort => {
        abort.throwIfAborted()
        return maintenance.handler(abort)
      }, signal)
      return this.scope ? this.scope.run(run) : run()
    }

    const job = this.managed.get(id)?.job ?? this.jobs.get(id)
    if (!job) return Promise.reject(new Error(`Unknown cron job: ${id}`))
    return this.scope ? this.scope.run(() => this.runJob(job, signal)) : this.runJob(job, signal)
  }

  /** Unlike host runNow, a user action must admit its own run or explicitly fail. */
  async triggerUserJob(id: string, signal: AbortSignal, trial: boolean) {
    signal.throwIfAborted()
    if (typeof trial !== 'boolean') throw new TypeError('Expected a boolean trial flag')
    const job = this.jobs.get(id)
    if (!job || !job.task || job.program || job.botWake || job.source === 'learning' || job.executionLimits ||
      (job.event && (job.event.type !== 'cron-tick' || job.event.source !== 'cron' || job.event.meta)) ||
      /^(default|system):/.test(id) || this.managed.has(id) || this.maintenance.has(id)) {
      throw new Error('Only user schedules can be triggered')
    }
    if (this.executing.has(id)) throw new Error('Schedule is busy')
    const workflow = `schedule:${id}`
    const admit = async () => {
      await this.flush()
      signal.throwIfAborted()
      if (this.stopped || !this.handler) throw new Error('Schedule service unavailable')
      if (this.executing.has(id)) throw new Error('Schedule is busy')
      if (this.jobs.get(id) !== job) throw new Error('Schedule changed before admission')
      if (job.enabled === false || !this.workflows.enabled(workflow)) throw new Error('Schedule or Workflow is paused')
      if (this.workflows.pending(workflow).length) throw new Error('Workflow pending or blocked; inspect v:workflows')
      this.syncWorkflow(job)
      const data = { scheduledAt: new Date().toISOString(), trigger: trial ? 'trial' : 'manual' }
      const [runId] = this.workflows.admit([{ workflow, source: { kind: 'schedule', id }, observations: [{ id: crypto.randomUUID(), data }] }])
      if (!runId) throw new Error('Workflow did not admit a schedule run')
      // Admission transfers cancellation and lifecycle ownership from the tool to
      // the Project. Never wait on a model turn (possibly the caller's own session).
      void this.runOwned(id, abort => this.workflows.drain(workflow, abort), undefined, job)
        .catch(error => console.error(`[cron] Workflow drain failed: ${runId}`, error))
      const run = this.workflows.inspectRuns(workflow, runId).find(r => r.id === runId)
      if (!run) throw new Error(`Workflow run unavailable: ${runId}`)
      return { runId, trial, status: run.status, ...(run.output ? { output: run.output } : {}),
        ...(run.output?.sessionId ? { sessionId: run.output.sessionId } : {}) }
    }
    return this.scope ? this.scope.run(admit) : admit()
  }

  /** Cancellation is independent of enablement: disabling only prevents future timer admissions. */
  async cancelRun(id: string): Promise<boolean> {
    const queued = id === WORK_DISPATCH_ID && this.workEvents.clear()
    const pending = this.executing.get(id)
    if (!pending) return queued
    this.running.get(pending)?.abort(new Error('Automation cancelled'))
    await Promise.allSettled([pending])
    return true
  }

  /** Install a normal persisted default once; user removal and preferences survive reload. */
  async ensureDefaultJob(key: string, def: CronJobDef): Promise<void> {
    if (this.stopped) throw new Error('CronService is stopped')
    if (!key || key.length > 100) throw new TypeError('Invalid automation default key')
    if (retired(`default:${key}`) || this.initializedDefaults.has(key)) return
    // A stable installation identity also deduplicates a restart between the job and marker writes.
    const id = `default:${key}`
    if (!this.jobs.has(id)) {
      const flow = this.workflows.inspectDefinition(`schedule:${id}`)
      const node = flow?.nodes[0]
      if (flow && flow.enabled && flow.source.kind === 'schedule' && flow.source.id === id && node?.kind === 'schedule-action'
        && isCronJob(node.job) && !this.workflows.hasAdmitted(flow.id)
        && (canonical(node.job) === canonical({ ...def, id, createdAt: node.job.createdAt })
          || id === WORK_DISPATCH_ID && canonical(def) === canonical(WORK_DISPATCH_AUTOMATION)
            && canonical(node.job) === canonical({ ...def, id, createdAt: node.job.createdAt, schedule: 'every 60s' }))) {
        // Resume only an identical default installation (including the prior Work
        // template) whose Workflow committed before jobs.json. Never revive edits.
        const restored = structuredClone(node.job)
        if (restored.schedule !== def.schedule) {
          restored.schedule = def.schedule
          this.syncWorkflow(restored)
        }
        this.jobs.set(id, restored)
        this.scheduleCron(restored)
      } else this.addJob(def, id)
    }
    this.initializedDefaults.add(key)
    await this.saveJobs()
  }

  /**
   * Register a callback invoked whenever a job is removed (including auto-removal
   * of `deleteAfterRun` one-shot jobs). Used to clean up linked resources such
   * as event subscriptions.
   */
  setOnJobRemoved(cb: (jobId: string) => void): void {
    this.onJobRemovedCb = cb
  }

  async start(): Promise<void> {
    if (!this.workflows.available) throw new Error('Schedule requires an active Workflow runtime')
    const generation = ++this.lifecycleGeneration
    await this.flush()
    await this.loadJobs()
    if (generation !== this.lifecycleGeneration || !this.workflows.available) throw new Error('Schedule startup superseded or Workflow stopped')
    this.stopped = false
    for (const job of this.jobs.values()) {
      this.syncWorkflow(job)
      this.scheduleCron(job)
    }
    for (const [id, { job }] of this.managed) { this.syncWorkflow(job); this.scheduleManaged(id) }
    for (const [id, task] of this.maintenance) this.scheduleInterval(id, task.intervalMs, true)
    console.info(`[cron] Cron service started (${this.jobs.size} jobs)`)
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration++
    this.stopped = true
    this.workEvents.clear()
    for (const scheduled of this.scheduledJobs.values()) {
      scheduled.stop()
    }
    this.scheduledJobs.clear()
    for (const timer of this.intervals.values()) clearInterval(timer)
    this.intervals.clear()
    for (const controller of this.running.values()) controller.abort(new Error('Cron service stopped'))
    await Promise.allSettled(this.running.keys())
    await this.flush()
    console.info('[cron] Cron service stopped')
  }

  addJob(def: CronJobDef, id = globalThis.crypto.randomUUID().slice(0, 8)): string {
    if (retired(id)) throw new Error('Retired cron job')
    if (this.stopped) throw new Error('CronService is stopped')
    if (this.workflows.hasWorkflowIdentity(`schedule:${id}`) || this.jobs.has(id) || this.managed.has(id) || this.maintenance.has(id)) throw new TypeError('Duplicate cron job ID')
    const job: CronJob = {
      ...structuredClone(def),
      id,
      createdAt: new Date().toISOString(),
    }
    if (!isCronJob(job)) throw new TypeError('Invalid cron job')
    validateSchedule(job, this.timezone)
    this.jobs.set(id, job)
    this.syncWorkflow(job)
    this.scheduleCron(job)
    this.saveJobs().catch((error) => console.error('[cron] Failed to save jobs', error))
    this.onChanged?.('inventory')
    console.info(
      `[cron] Added cron job: id=${id}, schedule=${def.schedule}, target=${def.target?.sessionId ?? 'fresh session per run'}`,
    )
    return id
  }

  removeJob(id: string): boolean {
    if (this.stopped) throw new Error('CronService is stopped')
    const scheduled = this.scheduledJobs.get(id)
    if (scheduled) {
      scheduled.stop()
      this.scheduledJobs.delete(id)
    }
    if (id === WORK_DISPATCH_ID) {
      this.workEvents.clear()
      if (this.idleFallback) this.idleFallback.lastFull = undefined
    }
    const removed = this.jobs.delete(id)
    if (removed) {
      if (this.workflows.available && this.workflows.enabled(`schedule:${id}`) !== undefined) this.workflows.manage(`schedule:${id}`, 'pause')
      this.saveJobs().catch((error) => console.error('[cron] Failed to save jobs', error))
      console.info(`[cron] Removed cron job: ${id}`)
      this.onJobRemovedCb?.(id)
      this.onChanged?.('inventory')
    }
    return removed
  }

  /** Update a persisted user job without cancelling an admitted execution. */
  async setJobEnabled(id: string, enabled: boolean): Promise<boolean> {
    if (this.stopped) throw new Error('CronService is stopped')
    const job = this.jobs.get(id)
    if (!job) return false
    if (typeof enabled !== 'boolean') throw new TypeError('Enabled must be a boolean')
    const changed = (job.enabled !== false) !== enabled
    if (changed) {
      job.enabled = enabled
      if (job.program && !enabled) this.workEvents.clear()
      this.scheduledJobs.get(id)?.stop()
      this.scheduledJobs.delete(id)
      this.scheduleCron(job)
    }
    // Retry persistence even when memory already reflects a previous failed save.
    await this.saveJobs()
    this.syncWorkflow(job)
    if (changed) this.onChanged?.('inventory')
    return true
  }

  /** Same persistence/timer lifecycle as ordinary jobs; only host API can configure programs. */
  async configureProgram(id: string, program: WorkDispatchConfig, schedule?: string): Promise<void> {
    if (this.stopped) throw new Error('CronService is stopped')
    const prior = this.jobs.get(id)
    if (!prior?.program) throw new TypeError('Unknown program automation')
    const next = { ...prior, program, ...(schedule ? { schedule } : {}) }
    if (!isCronJob(next)) throw new TypeError('Invalid program automation')
    validateSchedule(next, this.timezone)
    if (schedule) this.initializedDefaults.add(workFallbackMigration)
    this.jobs.set(id, next)
    this.scheduledJobs.get(id)?.stop()
    this.scheduledJobs.delete(id)
    this.scheduleCron(next)
    await this.saveJobs()
    this.syncWorkflow(next)
    this.onChanged?.('inventory')
  }

  private syncWorkflow(job: CronJob): void {
    if (this.stopped || !this.workflows.available) return
    const id = `schedule:${job.id}`
    const old = this.workflows.inspectDefinition(id)
    const replay = (job.program || job.source === 'learning' || this.managed.has(job.id) || job.id.startsWith('default:')) ? 'safe' as const : undefined
    const node = { kind: 'schedule-action' as const, action: job.program || job.source === 'learning' ? 'program' as const : scheduleDelivery(job)?.kind === 'automation' ? 'agent' as const : 'session' as const, job: JSON.parse(JSON.stringify(job)), delivery: scheduleDelivery(job)!, ...(replay ? { replay } : {}) }
    // Do not rewrite equivalent legacy definitions on startup. Saved run snapshots remain untouched.
    const comparable = (nodes: unknown[]) => nodes.map(raw => {
      const { delivery: _delivery, ...rest } = raw as Record<string, unknown>
      if (this.managed.has(job.id) && rest.job && typeof rest.job === 'object') {
        const { createdAt: _createdAt, ...config } = rest.job as Record<string, unknown>
        rest.job = config
      }
      return rest
    })
    const changed = !old || old.gate !== undefined || canonical(comparable(old.nodes)) !== canonical(comparable([node]))
    this.workflows.define({ id, name: job.name ?? job.task?.slice(0, 160) ?? job.id, owner: job.originSessionId ?? job.target?.sessionId,
      revision: old ? old.revision + Number(changed) : 1, source: { kind: 'schedule', id: job.id }, enabled: old?.enabled ?? true, nodes: !changed && old ? old.nodes : [node] })
  }
  /** Update or replace a host-owned BOT wake job in-place without triggering Workflow ID retirement. */
  async upsertBotWakeJob(id: string, definition: CronJobDef): Promise<string> {
    if (this.stopped) throw new Error('CronService is stopped')
    if (!definition.botWake) throw new TypeError('BOT wake definition required')
    const old = this.jobs.get(id)
    if (!old) return this.addJob(definition, id)
    if (!old.botWake) throw new TypeError('Existing cron job is not a BOT wake job')
    const job: CronJob = {
      ...structuredClone(definition),
      id,
      createdAt: old.createdAt,
      enabled: true,
    }
    if (!isCronJob(job)) throw new TypeError('Invalid cron job')
    validateSchedule(job, this.timezone)
    this.jobs.set(id, job)
    this.scheduledJobs.get(id)?.stop()
    this.scheduledJobs.delete(id)
    await this.saveJobs()
    if (this.stopped || this.jobs.get(id) !== job) return id
    this.syncWorkflow(job)
    this.scheduleCron(job)
    this.onChanged?.('inventory')
    return id
  }
  async updateJob(id: string, definition: CronJobDef): Promise<string> {
    const old = this.jobs.get(id)
    if (this.stopped || !old || old.program || old.botWake || old.source === 'learning') throw new Error('Only user schedule jobs can be revised')
    const job = { ...structuredClone(definition), id, createdAt: old.createdAt, enabled: old.enabled }
    if (!isCronJob(job)) throw new TypeError('Invalid cron job')
    if (job.schedule === old.schedule) {
      if (old.intervalAnchor === undefined) delete job.intervalAnchor
      else job.intervalAnchor = old.intervalAnchor
    }
    validateSchedule(job, this.timezone)
    this.jobs.set(id, job)
    this.scheduledJobs.get(id)?.stop(); this.scheduledJobs.delete(id)
    await this.saveJobs()
    if (this.stopped || this.jobs.get(id) !== job) return id
    this.syncWorkflow(job)
    this.scheduleCron(job)
    this.onChanged?.('inventory')
    return id
  }
  workflowStatus(id: string) {
    const pending = this.workflows.pending(`schedule:${id}`)
    return { id: `schedule:${id}`, pending: pending.length, blocked: pending.filter(r => r.status === 'blocked').length }
  }
  isRunning(id: string): boolean { return this.executing.has(id) }

  listJobs(): CronJob[] {
    return structuredClone([...this.jobs.values(), ...[...this.managed.values()].map(m => m.job)])
  }

  /** A linked schedule already owns a way to continue this Session. */
  hasSessionJob(sessionId: string): boolean {
    const matches = (job: CronJob) => job.target?.sessionId === sessionId
      || (!(job.session === 'fresh' && job.independent) && (job.originSessionId === sessionId || job.workspaceRoot === sessionId))
    for (const job of this.executingSessionJobs.values()) if (matches(job)) return true
    for (const job of this.jobs.values()) if (job.enabled !== false && matches(job)) return true
    for (const { job } of this.managed.values()) if (job.enabled !== false && matches(job)) return true
    return false
  }

  nextJobRun(id: string): string | null {
    return this.scheduledJobs.get(id)?.nextRuns(1)[0]?.toISOString() ?? null
  }

  /** Validate a prospective definition without registering, persisting or arming it. */
  previewSchedule(def: CronJobDef): SchedulePreview {
    const job = { ...structuredClone(def), id: 'preview', createdAt: new Date().toISOString() }
    if (!isCronJob(job)) throw new TypeError('Invalid cron job')
    return validateSchedule(job, this.timezone, job.deleteAfterRun ? 1 : 3)
  }

  schedulePreview(id: string): SchedulePreview {
    const managed = this.managed.get(id)
    const job = managed?.job ?? this.jobs.get(id)
    if (!job) throw new Error(`Unknown cron job: ${id}`)
    const count = job.deleteAfterRun ? 1 : 3
    const paused = this.stopped || job.enabled === false || this.workflows.enabled(`schedule:${id}`) === false
    if (managed) {
      const runs = paused || managed.nextAt === undefined ? [] : intervalRuns(managed.nextAt, managed.intervalMs, count)
      return { kind: 'interval', nextRuns: runs.map(date => date.toISOString()) }
    }
    const plan = timing(job, this.timezone)
    const runs = paused ? [] : this.scheduledJobs.get(id)?.nextRuns(count) ?? []
    return { kind: plan.kind, ...('timezone' in plan ? { timezone: plan.timezone } : {}), nextRuns: runs.map(date => date.toISOString()) }
  }

  // ── Internal ──────────────────────────────────────────────────────────

  private scheduleCron(job: CronJob): void {
    if (this.stopped || this.jobs.get(job.id) !== job) return
    if (job.enabled === false) return
    try {
      this.scheduledJobs.get(job.id)?.stop()
      const plan = timing(job, this.timezone)
      if (job.program && this.idleFallback) this.idleFallback.lastFull = undefined
      const scheduled = startTimer(plan, async () => {
        if (this.scheduledJobs.get(job.id) !== scheduled || job.enabled === false) return
        const workflow = `schedule:${job.id}`
        const pending = this.workflows.pending(workflow)
        if (pending.length && pending.every(run => run.trial)) {
          // The trial is already durable. Queue exactly one formal tick behind it,
          // even if the trial spans this deadline. Further ticks coalesce normally.
          // The ordered lane cannot pass a blocked trial without explicit resolution.
          if (!this.workflows.enabled(workflow)) return
          this.admitTick(job, job.program ? 'fallback' : 'timer')
          const active = this.executing.get(job.id)
          if (active) await Promise.allSettled([active])
          await this.workflows.settle([workflow])
          if (!this.workflows.pending(workflow).some(run => run.status === 'blocked')) {
            await this.runOwned(job.id, abort => this.workflows.drain(workflow, abort), undefined, job)
          }
          return
        }
        if (this.executing.has(job.id) || pending.some(run => run.status === 'blocked')) return
        const run = () => {
          if (job.id === WORK_DISPATCH_ID && job.program && !pending.length && !job.deleteAfterRun
            && /^every\s+(60s|1m)$/i.test(job.schedule) && this.workflows.enabled(workflow) === true
            && this.skipIdleFallback()) return
          return this.runJob(job, undefined, job.program ? 'fallback' : 'timer')
        }
        return this.scope ? this.scope.run(run) : run()
      })
      this.scheduledJobs.set(job.id, scheduled)
    } catch (err) {
      console.error(
        `[cron] Invalid cron schedule: id=${job.id}, schedule=${job.schedule}`,
        err,
      )
    }
  }

  private async runJob(job: CronJob, signal?: AbortSignal, trigger?: WorkDispatchTrigger | 'timer'): Promise<void> {
    return this.runOwned(job.id, abort => this.executeJob(structuredClone(job), abort, trigger), signal, job)
  }

  private async runOwned(id: string, execute: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal, job?: CronJob): Promise<void> {
    if (this.stopped) return
    const existing = this.executing.get(id)
    if (existing) return existing
    const controller = new AbortController()
    const abort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    if (job?.program) this.workEvents.clear()
    const pending = Promise.resolve().then(() => execute(controller.signal))
    this.running.set(pending, controller)
    this.executing.set(id, pending)
    if (job) this.executingSessionJobs.set(id, job)
    if (!this.maintenance.has(id)) this.onChanged?.('execution')
    try {
      await pending
    } finally {
      this.running.delete(pending)
      this.executing.delete(id)
      if (job?.program) this.workEvents.settled()
      this.executingSessionJobs.delete(id)
      if (!this.maintenance.has(id)) this.onChanged?.('execution')
      signal?.removeEventListener('abort', abort)
    }
  }

  private admitTick(job: CronJob, trigger?: WorkDispatchTrigger | 'timer'): void {
    this.syncWorkflow(job)
    this.workflows.admit([{ workflow: `schedule:${job.id}`, source: { kind: 'schedule', id: job.id },
      observations: [{ id: crypto.randomUUID(), data: { scheduledAt: new Date().toISOString(), ...(trigger && { trigger }) } }] }])
  }

  private async executeJob(job: CronJob, signal: AbortSignal, trigger?: WorkDispatchTrigger | 'timer'): Promise<void> {
    const handler = this.managed.get(job.id)?.handler ?? this.handler
    if (!handler) {
      console.warn(`[cron] No handler configured, skipping job: ${job.id}`)
      return
    }

    console.info(
      `[cron] Executing cron job: id=${job.id}, schedule=${job.schedule}`,
    )
    try {
      signal.throwIfAborted()
      {
        await this.flush() // Admit only after user Schedule configuration is durable.
        const workflow = `schedule:${job.id}`
        if (this.workflows.enabled(workflow) === false) return
        // Drop overlapping ticks, including durable blocked/retry state after restart. No catch-up burst.
        if (job.program && trigger && (signal.aborted || this.stopped || this.jobs.get(job.id)?.enabled === false || !this.isCurrentJob(job))) return
        if (!this.workflows.pending(workflow).length) this.admitTick(job, trigger)
        await this.workflows.drain(workflow, signal)
        if (this.workflows.pending(workflow).length) throw new Error('Workflow action pending or blocked; inspect v:workflows')
      }
    } catch (err) {
      console.error(`[cron] Cron job execution failed: ${job.id}`, err)
      return // Keep one-shot sources when admission/effect did not complete.
    }
  }

  private async loadJobs(): Promise<void> {
    const raw = await readFileIfExists(this.jobsPath)
    if (raw === undefined) return
    const parsed = parseStoredCronJobs(JSON.parse(raw), this.scope?.projectId)
    if (parsed.jobs.some(job => this.maintenance.has(job.id))) throw new TypeError('Cron job conflicts with maintenance')
    this.retiredJobs = parsed.jobs.filter(job => retired(job.id))
    this.jobs = new Map(parsed.jobs.filter(job => !retired(job.id)).map(job => [job.id, job]))
    this.initializedDefaults = new Set(parsed.initializedDefaults)
    const job = this.jobs.get(WORK_DISPATCH_ID)
    if (job?.program && job.schedule === 'every 60s' && !this.initializedDefaults.has(workFallbackMigration)
      && job.enabled !== undefined && this.initializedDefaults.has(WORK_DISPATCH_DEFAULT_KEY)
      && !this.workflows.pending(`schedule:${job.id}`).length) {
      // Legacy jobs have no explicit-frequency flag. Only upgrade the exact old
      // template (including policy) apart from enablement and installation time.
      const legacy = { ...WORK_DISPATCH_AUTOMATION, id: job.id, createdAt: job.createdAt, enabled: job.enabled, schedule: 'every 60s' }
      if (canonical(job) === canonical(legacy)) job.schedule = WORK_DISPATCH_AUTOMATION.schedule
      this.initializedDefaults.add(workFallbackMigration)
      await this.saveJobs()
    }
  }

  async flush(): Promise<void> {
    let pending: Promise<void>
    do {
      pending = this.persistenceTail
      await pending
    } while (pending !== this.persistenceTail)
    if (this.persistenceError !== undefined) throw this.persistenceError
  }

  private saveJobs(acknowledgeReflection = false): Promise<void> {
    const defaults = new Set(this.initializedDefaults)
    const jobs = structuredClone([...this.jobs.values(), ...this.retiredJobs])
    const pending = this.persistenceTail.then(async () => {
      await mkdir(workspacePath(this.workspace, '.cron'), { recursive: true })
      // Publish the opt-in only after its own write succeeds. A later queued save
      // must neither persist a failed opt-in nor overwrite a successful one.
      if (acknowledgeReflection || this.initializedDefaults.has(reflectionOptIn)) defaults.add(reflectionOptIn)
      writePrivateFile(this.jobsPath, JSON.stringify({ version: 1, ownershipVersion: 2,
        ...(defaults.size ? { initializedDefaults: [...defaults] } : {}), jobs }, null, 2))
      if (acknowledgeReflection) this.initializedDefaults.add(reflectionOptIn)
    })
    this.persistenceTail = pending.then(
      () => { this.persistenceError = undefined },
      (error) => { this.persistenceError = error },
    )
    return pending
  }
}
