import type { SessionManager } from '../sessions/session-manager.ts'
import type { SessionState } from '../sessions/session-store.ts'
import type { CronService } from './service.ts'
import { REFLECTION_DIARY_ID } from './defaults.ts'
import { LEARNING_AUTOMATIONS, resolveAutomationSession, SYSTEM_AUTOMATIONS, type AutomationSessionRef, type LearningOutcome } from './contracts.ts'
import type { AutomationPeriod, AutomationProfile, AutomationProfilePolicy, LearningBatches, LearningReceipts, ScheduleActivity } from './profile-contract.ts'

export const PERIOD_DAYS = { '24h': 1, '7d': 7, '30d': 30 } as const
export function isAutomationPeriod(value: string): value is AutomationPeriod { return Object.hasOwn(PERIOD_DAYS, value) }

type Pipeline = keyof typeof LEARNING_AUTOMATIONS
interface BatchSnapshot {
  createdAt: string; attempts: string[]; state: 'pending' | 'running' | 'done'; parked: boolean; mediaParked?: boolean
  artifacts: number; events: number; evaluated: number
}
export interface LearningProfileWindow {
  selected: ReadonlySet<string>; lastActivity: ReadonlyMap<string, number>; asOf: number; days: number; signal?: AbortSignal
}
interface ProfileSources {
  contextReflection?(from: number, asOf: number): AutomationProfile['contextReflection']
  encapsulation?(window: LearningProfileWindow): AutomationProfile['encapsulation']
  reflection?(window: LearningProfileWindow): AutomationProfile['reflection']
  diary?(): AutomationProfile['diary']
  batches?(pipeline: Pipeline): BatchSnapshot[]
  efficiency?(id: string, from: number, asOf: number): AutomationProfile['efficiency']
  schedule?(id: string, from: number, asOf: number): ScheduleActivity | undefined
}

function batchTotals(rows: BatchSnapshot[], selected: Set<string>): LearningBatches {
  const totals: LearningBatches = {
    touched: 0, acknowledged: 0, retried: 0, recovered: 0, artifacts: 0, events: 0, evaluated: 0,
    unfinishedWithWrites: 0, backlog: { pending: 0, running: 0, parked: 0 },
  }
  const { backlog } = totals
  for (const row of rows) {
    if (row.state !== 'done') {
      backlog[row.state]++
      if (row.parked) {
        backlog.parked++
        if (row.mediaParked) backlog.mediaParked = (backlog.mediaParked ?? 0) + 1
      }
      if (!backlog.oldestAt || Date.parse(row.createdAt) < Date.parse(backlog.oldestAt)) backlog.oldestAt = row.createdAt
    }
    if (!row.attempts.some(id => selected.has(id))) continue
    totals.touched++
    if (row.state === 'done') totals.acknowledged++
    else if (row.artifacts || row.events) totals.unfinishedWithWrites++
    if (row.attempts.length > 1) {
      totals.retried++
      if (row.state === 'done') totals.recovered++
    }
    // The ledger replaces revisions by path within a batch. Attempt receipts are cumulative, never additive.
    totals.artifacts += row.artifacts
    totals.events += row.events
    totals.evaluated += row.evaluated
  }
  return totals
}

const emptyRuns = (): AutomationProfile['runs'] => ({ total: 0, completed: 0, failed: 0, partial: 0, cancelled: 0, running: 0, unknown: 0, full: 0, delta: 0 })
const emptyReceipts = (): LearningReceipts => ({ applied: 0, no_change: 0, partial: 0, blocked: 0, draft_only: 0, unknown: 0 })
type Day = NonNullable<AutomationProfile['daily']>[number]

/** Preserve the original mixed run counts for older clients; receipt and execution axes are independent. */
function countRun(bucket: Pick<Day, 'runs' | 'learningOutcomes'>, ref: AutomationSessionRef,
  execution: SessionState['executionStatus'], receipt: LearningOutcome | undefined) {
  const { runs, learningOutcomes } = bucket
  runs.total++
  if (ref.config?.organizationMode) runs[ref.config.organizationMode]++
  if (learningOutcomes) learningOutcomes[receipt?.status ?? 'unknown']++
  if (ref.legacy) runs.unknown++
  else if (execution === 'failed' || execution === 'cancelled') runs[execution]++
  else if (ref.organization?.status === 'partial' || receipt?.status === 'partial') runs.partial++
  else if (execution === 'completed' && ref.config?.source === 'learning' && !receipt) runs.unknown++
  else if (execution === 'completed') runs.completed++
  else if (['running', 'waiting', 'pending'].includes(execution ?? '')) runs.running++
  else runs.unknown++
}

/** Automation adapter over the shared persisted session usage source; HTTP and virtual reads agree. */
export class AutomationProfileService {
  constructor(private cron: CronService, private sessions: SessionManager, readonly projectId: string,
    private policy?: AutomationProfilePolicy, private now: () => number = Date.now,
    private learningOutcome?: (sessionId: string) => LearningOutcome | undefined, private sources: ProfileSources = {}) {}
  async featureIds(): Promise<string[]> {
    const ids = new Set([...this.cron.listJobs().map(job => job.id), ...Object.values(SYSTEM_AUTOMATIONS).map(job => job.id)])
    if (this.sources.contextReflection) ids.add(LEARNING_AUTOMATIONS.reflector.id)
    for (const state of await this.sessions.automationFeatureStates()) {
      const automation = state?.projectId === this.projectId ? resolveAutomationSession(state) : undefined
      if (automation && automation.jobId !== 'system:work-observer' && automation.config?.agentType !== 'work-observer') ids.add(automation.jobId)
    }
    return [...ids]
  }
  async query(featureId: string, signal?: AbortSignal, period: AutomationPeriod = '24h'): Promise<AutomationProfile | undefined> {
    if (typeof featureId !== 'string' || !featureId.trim() || featureId.length > 128) throw new TypeError('Invalid automation feature')
    if (!isAutomationPeriod(period)) throw new TypeError('Invalid automation period')
    if (featureId === 'system:work-observer') return undefined
    signal?.throwIfAborted()
    const records = (await this.sessions.listHistoryStates({ jobId: featureId })).flatMap(state => {
      if (!state || state.projectId !== this.projectId) return []
      const automation = resolveAutomationSession(state)
      return automation?.jobId === featureId && automation.config?.agentType !== 'work-observer' ? [{ state, automation }] : []
    })
    signal?.throwIfAborted()
    const job = this.cron.listJobs().find(job => job.id === featureId)
    const organizer = featureId === SYSTEM_AUTOMATIONS.organizer.id
    const asOf = this.now(), from = asOf - PERIOD_DAYS[period] * 86_400_000
    const contextReflection = featureId === LEARNING_AUTOMATIONS.reflector.id ? this.sources.contextReflection?.(from, asOf) : undefined
    if (!job && !organizer && !records.length && !contextReflection) return undefined
    const pipeline = (Object.keys(LEARNING_AUTOMATIONS) as Pipeline[]).find(key => LEARNING_AUTOMATIONS[key].id === featureId)
    const selected = new Set<string>()
    const lastActivity = new Map<string, number>()
    const totals = { runs: emptyRuns(), learningOutcomes: pipeline ? emptyReceipts() : undefined }
    const days = new Map<string, Day>()
    const executionOutcomes = { completed: 0, failed: 0, cancelled: 0, running: 0, unknown: 0 }
    const organizationOutcomes = organizer ? { completed: 0, partial: 0, running: 0, unknown: 0, committedRuns: 0, patches: 0, coveredCount: 0 } : undefined
    for (const { state, automation } of records) {
      const started = Date.parse(automation.startedAt)
      if ((pipeline === 'encapsulator' || pipeline === 'reflector') && !automation.legacy && automation.config?.source === 'learning'
        && state.executionStatus === 'completed' && state.lastActivityAt) {
        const last = Date.parse(state.lastActivityAt)
        if (last >= started && last < asOf) lastActivity.set(state.sessionId, last)
      }
      if (!(started >= from && started < asOf) || selected.has(state.sessionId)) continue
      selected.add(state.sessionId)
      const date = new Date(started).toISOString().slice(0, 10)
      const day: Day = days.get(date) ?? { date, runs: emptyRuns(), ...(pipeline && { learningOutcomes: emptyReceipts() }), ...(organizer && { committedRuns: 0 }) }
      days.set(date, day)
      const execution = state.executionStatus
      const receipt = !automation.legacy && automation.config?.source === 'learning' ? this.learningOutcome?.(state.sessionId) : undefined
      countRun(totals, automation, execution, receipt)
      countRun(day, automation, execution, receipt)
      if (execution === 'completed' || execution === 'failed' || execution === 'cancelled') executionOutcomes[execution]++
      else if (['running', 'waiting', 'pending'].includes(execution ?? '')) executionOutcomes.running++
      else executionOutcomes.unknown++
      if (organizationOutcomes) {
        const outcome = automation.organization
        organizationOutcomes[outcome?.status ?? 'unknown']++
        if (outcome) {
          organizationOutcomes.patches += outcome.patches ?? 0
          organizationOutcomes.coveredCount += outcome.coveredCount ?? 0
          if (outcome.patches > 0) {
            organizationOutcomes.committedRuns++
            day.committedRuns = (day.committedRuns ?? 0) + 1
          }
        }
      }
    }
    const learningBatches = pipeline && this.sources.batches ? batchTotals(this.sources.batches(pipeline), selected) : undefined
    const window = { selected, lastActivity, asOf, days: PERIOD_DAYS[period], signal }
    const encapsulation = pipeline === 'encapsulator' ? this.sources.encapsulation?.(window) : undefined
    const reflection = pipeline === 'reflector' ? this.sources.reflection?.(window) : undefined
    const diary = featureId === REFLECTION_DIARY_ID ? this.sources.diary?.() : undefined
    const scheduleActivity = organizer ? undefined : this.sources.schedule?.(featureId, from, asOf)
    // Include events from older runs still active within the window, not only new runs.
    const usage = await this.sessions.getAutomationUsage(records.map(record => record.state.sessionId), from, asOf, signal)
    const organizationScopes: AutomationProfile['organizationScopes'] = organizer ? {} : undefined
    if (organizationScopes) for (const mode of ['full', 'delta'] as const) {
      const scoped = records.filter(record => record.automation.config?.organizationMode === mode)
      organizationScopes[mode] = await this.sessions.getAutomationUsage(scoped.map(record => record.state.sessionId), from, asOf, signal)
    }
    const frequency: AutomationProfile['frequency'] = this.policy?.(featureId) ?? (job
      ? { kind: 'schedule', scope: 'configured_job', description: job.schedule, schedule: job.schedule }
      : { kind: 'unknown', scope: 'historical_unknown', description: 'Current runtime policy unavailable; historical snapshots are not current frequency.' })
    return {
      featureId, period, window: { from: new Date(from).toISOString(), asOf: new Date(asOf).toISOString(), timezone: 'UTC', semantics: 'events_completed_in_window_runs_started_in_window' },
      frequency, contextReflection, enabled: contextReflection?.enabled ?? (job ? job.enabled !== false : frequency.organizer?.enabled), sessionMode: job ? job.session ?? 'existing' : organizer ? 'fresh' : undefined,
      ...totals, daily: [...days.values()].sort((a, b) => b.date.localeCompare(a.date)), usage, executionOutcomes,
      learningBatches, encapsulation, reflection, diary, organizationOutcomes, organizationScopes, scheduleActivity,
      efficiency: this.sources.efficiency?.(featureId, from, asOf),
      coverage: usage.coverage === 'partial' || usage.scanLimitReached || usage.untrackedSessions || usage.unknownUsageCalls ? 'partial' : usage.trackedSessions ? 'complete' : 'unknown',
      limitations: [...(usage.scanLimitReached ? ['Source scan capped at 100,000 records; all displayed counts and known tokens are lower bounds.'] : []), 'Provider calls are persisted provider.chat completions, including failures; transport retries are not separate calls.',
        'Tool calls count distinct persisted tool result IDs; interrupted calls without a result and nested direct tool invocations may be absent.',
        'Missing historical telemetry is unknown, not zero. Known token totals are subtotals when usage is incomplete.',
        'This view does not display cache and reasoning breakdowns, durations or costs. No budget estimates or quality scores.'] }
  }
}
