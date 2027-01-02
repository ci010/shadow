import { z } from 'zod'
import { REASONING_EFFORTS } from '../agent/llm-config.ts'
import { WorkConflict } from '../initiatives/work-contract.ts'
import type { ProjectScope } from './scope.ts'
export const organizationConfigSchema = z.object({
  enabled: z.boolean().default(true),
  model: z.string().trim().min(1).max(512).optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
})
export class OrganizationConflict extends WorkConflict {
  constructor(readonly code: 'organization_already_queued' | 'organization_no_topics' | 'organization_stopped' | 'organization_disabled') {
    super(code === 'organization_already_queued' ? 'Organization is already running or queued.' : code)
  }
}
/** Single-flight manual and debounced delta admission. Persisted source sequences, not
 * the in-memory hints, determine whether an automatic execution is necessary. */
export class OrganizationController {
  private organizerEnabled: boolean
  private stopped = false
  private started = false
  private controller?: AbortController
  private running?: Promise<void>
  private manualPending = false
  private manualJob?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private firstHint?: number
  private automaticJob?: Promise<void>
  private lastHint?: number
  private enabledEpoch = 0
  private retryAfter = 0
  private lastAutomaticError?: 'organization_delta_check_failed' | 'organization_execution_failed'
  private automaticFailures=0
  private lastCheckedAt?: string
  private nextAutomaticAt?: string
  constructor(private deps: {
    scope: ProjectScope
    organize?(mode: 'full' | 'delta', signal: AbortSignal, automatic: boolean): Promise<void>
    hasDelta?(): Promise<boolean>
    /** Project-local durable lane, including retries recovered after restart. */
    pendingWorkflow?(): { status: string } | undefined
    preflight?(): { busy: number; cooling: number; hierarchyCooling?: boolean } | undefined
    idleMs?: number
    organizationStatus?(): { mode:'full'|'delta'; status:'running'|'completed'|'partial'; coveredCount:number; manifestCount:number; patches:number } | undefined
    changed(): void
    debounceMs?: number
    maxWaitMs?: number
    retryMs?: number
  }, enabled = true) { this.organizerEnabled = enabled }
  /** Startup/re-enable reconciliation also recovers changes made while disabled. */
  start(): void { if (this.started || this.stopped) return; this.started = true; this.notify() }
  notify(): void {
    if (this.stopped || !this.organizerEnabled || !this.deps.hasDelta) return
    this.lastHint = Date.now()
    this.firstHint ??= this.lastHint
    this.schedule()
  }
  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.nextAutomaticAt = undefined
  }
  private schedule(idle = false): void {
    if (!this.started || !this.deps.hasDelta || this.stopped || !this.organizerEnabled || this.automaticJob || this.manualPending || this.running) return
    this.clearTimer()
    const now = Date.now()
    const retry = this.deps.retryMs ?? 60_000
    // Real hints replace the polling deadline, even if they arrived during a
    // manual job or preflight. Polling itself never starts a debounce window.
    const due = this.firstHint !== undefined && this.lastHint !== undefined
      ? Math.min(this.lastHint + (this.deps.debounceMs ?? 120_000), this.firstHint + (this.deps.maxWaitMs ?? 600_000))
      : now + (idle ? this.deps.idleMs ?? 900_000 : retry)
    const wait = Math.max(0, due - now, this.retryAfter - now)
    this.nextAutomaticAt = new Date(now + wait).toISOString()
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.nextAutomaticAt = undefined
      const job = this.automatic()
      this.automaticJob = job
      void job.finally(() => {
        this.automaticJob = undefined
        this.schedule(this.idle)
        // Publish the completed check together with its next retry deadline.
        this.deps.changed()
      })
    }, wait)
    this.timer.unref?.()
  }
  private idle = false
  private deferred = false
  private workflowOwnsAdmission(): boolean {
    if (!this.deps.pendingWorkflow) return false
    const run = this.deps.scope.run(this.deps.pendingWorkflow)
    if (!run) { this.deferred = false; return false }
    // A new observation cannot overtake this lane. Workflow owns retries and
    // replay confirmation. Poll cheaply, preserving any actual failure until
    // reconciliation succeeds; never clear the lane or submit a second ID.
    if (!this.deferred) {
      const reason = run.status === 'blocked' ? 'blocked' : run.status === 'retry' ? 'retry' : 'active'
      console.info(`[organization] automatic delta deferred; workflow=${reason}`)
      this.deferred = true
    }
    return true
  }
  private async automatic(): Promise<void> {
    const epoch = this.enabledEpoch
    this.firstHint = this.lastHint = undefined
    this.idle = false
    let phase: 'check' | 'execute' = 'check'
    try {
      this.lastCheckedAt = new Date().toISOString()
      if (this.stopped || !this.organizerEnabled || this.workflowOwnsAdmission()) return
      const pending = await this.deps.scope.run(() => this.deps.hasDelta!())
      // A recovered or externally admitted run may have appeared during preflight.
      if (this.stopped || !this.organizerEnabled || epoch !== this.enabledEpoch || this.workflowOwnsAdmission()) return
      if (pending) {
        // Recheck persisted leftovers on the short cadence, not twice now.
        phase = 'execute'
        await this.organizeNow(new AbortController().signal, 'delta', true)
      } else {
        const result = this.deps.preflight?.()
        this.idle = !!result && !result.busy && !result.cooling && !result.hierarchyCooling
      }
      if (!this.stopped && this.organizerEnabled && epoch === this.enabledEpoch) {
        this.lastAutomaticError = undefined
        this.automaticFailures = this.retryAfter = 0
      }
    } catch {
      if (!this.stopped && this.organizerEnabled && epoch === this.enabledEpoch) {
        // Never surface provider/error payloads: they may contain evidence or prompts.
        this.automaticFailures++
        this.retryAfter = Date.now() + Math.min(3_600_000, (this.deps.retryMs ?? 60_000) * 2 ** Math.min(7, this.automaticFailures))
        this.lastAutomaticError = phase === 'check' ? 'organization_delta_check_failed' : 'organization_execution_failed'
        console.warn(`[organization] ${this.lastAutomaticError}; automatic reconciliation scheduled`)
      }
    }
  }
  update(enabled: boolean): void {
    const previous = this.organizerEnabled
    this.organizerEnabled = enabled
    if (!enabled) {
      this.enabledEpoch++
      this.clearTimer(); this.firstHint = this.lastHint = undefined
      this.automaticFailures = this.retryAfter = 0
      this.controller?.abort(new OrganizationConflict('organization_disabled'))
    } else if (!previous) this.notify()
    this.deps.changed()
  }
  status() { return { enabled: this.organizerEnabled, running: !!this.running, organization: this.deps.organizationStatus?.(),
    lastAutomaticError: this.lastAutomaticError, lastCheckedAt: this.lastCheckedAt, nextAutomaticAt: this.nextAutomaticAt } }
  organize(signal: AbortSignal, mode: 'full' | 'delta' = 'full'): Promise<void> {
    signal.throwIfAborted()
    if (!this.organizerEnabled) return Promise.reject(new OrganizationConflict('organization_disabled'))
    if (this.manualPending || this.running || this.automaticJob) return Promise.reject(new OrganizationConflict('organization_already_queued'))
    this.clearTimer()
    this.manualPending = true
    const job = (async () => {
      try { await this.organizeNow(signal, mode) }
      finally {
        this.manualPending = false; this.manualJob = undefined
        this.schedule()
        this.deps.changed()
      }
    })()
    this.manualJob = job
    this.deps.changed()
    return job
  }
  private async organizeNow(signal: AbortSignal, mode: 'full' | 'delta', automatic = false): Promise<void> {
    signal.throwIfAborted()
    if (!this.organizerEnabled) throw new OrganizationConflict('organization_disabled')
    if (this.stopped) throw new OrganizationConflict('organization_stopped')
    if (this.running) throw new OrganizationConflict('organization_already_queued')
    if (!this.deps.organize) throw new WorkConflict('Organization execution is unavailable')
    this.controller = new AbortController()
    // Match the guarded execution deadline; keep stricter parent and shutdown cancellation.
    const bounded = AbortSignal.any([signal, this.controller.signal, AbortSignal.timeout(30 * 60_000)])
    this.running = this.deps.scope.run(() => this.deps.organize!(mode, bounded, automatic))
    this.deps.changed()
    try { await this.running }
    finally { this.running = undefined; this.controller = undefined; this.deps.changed() }
  }
  async stop(): Promise<void> {
    this.stopped = true
    this.clearTimer(); this.firstHint = undefined
    this.controller?.abort(new OrganizationConflict('organization_stopped'))
    await Promise.allSettled([this.running, this.manualJob, this.automaticJob].filter((job): job is Promise<void> => !!job))
  }
}
