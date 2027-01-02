/** Public, aggregate-only telemetry. No prompts, errors, session IDs or model configuration. */
export interface AutomationFrequency {
  kind: 'event' | 'poll' | 'schedule' | 'unknown'
  description: string
  scope: 'current_runtime' | 'configured_job' | 'historical_unknown'
  intervalMs?: number
  schedule?: string
  /** Runtime only; suppressed timer opportunities are not Workflow attempts. */
  idleFallback?: { since: string; skipped: number; maxIntervalMs: number }
  organizer?: {
    registered: boolean; enabled: boolean; running: boolean; pendingRuns: number
    blockedRuns?: number; retryingRuns?: number
    lastCheckedAt?: string; nextAutomaticAt?: string
    lastAutomaticError?: 'organization_delta_check_failed' | 'organization_execution_failed'
    preflight?: { candidates: number; eligible: number; unchanged: number; busy: number; cooling: number; atCapacity: number; rotations?: number; suppressedUpdates?: number; hierarchyPending: boolean }
  }
}
export type { UsageMetrics as AutomationUsageMetrics } from '../sessions/profile-contract.ts'
import type { UsageMetrics as AutomationUsageMetrics } from '../sessions/profile-contract.ts'
export type AutomationPeriod = '24h' | '7d' | '30d'
/** Receipt counts are per attempt; missing receipts are not no-change. */
export interface LearningReceipts {
  applied: number; no_change: number; partial: number; blocked: number; draft_only: number; unknown: number
}
/** One current ledger snapshot per distinct non-excluded batch with an attempt in the period. */
export interface LearningBatches {
  touched: number; acknowledged: number; retried: number; recovered: number
  artifacts: number; events: number; evaluated: number; unfinishedWithWrites: number
  /** Current backlog across all dates, not limited to the selected period. */
  backlog: { pending: number; running: number; parked: number; mediaParked?: number; oldestAt?: string }
}
/** Completed scheduler handler attempts only, measured since instrumentation, not model sessions. */
export interface ScheduleActivity {
  since: string; partial: boolean; attempts: number; returned: number; failed: number; cancelled: number
  delivered: number; buffered: number; lastAt?: string
  triggers?: { event: number; fallback: number; startup: number; unclassified: number }
}
export interface SourceScan {
  segments: number; messages: number; selectedMessages: number; durationMs: number; overviewBytes: number
  cacheHits?: number; rechecks?: number
}
export interface ScanBreakdown {
  count: number; segments: number; messages: number; selectedMessages: number; durationMs: number; overviewBytes: number
  readBytes: number; priorRunBytes: number
}
export type AutomationTrigger = 'manual' | 'poll' | 'delta' | 'full'
export type AutomationStop = 'completed' | 'partial' | 'blocked' | 'draft_only' | 'failed' | 'cancelled' | 'timeout' | 'empty' | 'missing_receipt' | 'unfinished'
/** Completed host checks in the window. Line overlap is sampled within a bounded process-local cache. */
export interface AutomationEfficiency {
  since: string; partial: boolean; checks: number; admitted: number; retries: number
  triggers: Partial<Record<AutomationTrigger, number>>
  stops: Partial<Record<AutomationStop, number>>
  staleTopics: number
  stalls: { repeated: number; failed: number }
  reads: { pages: number; bytes: number; withinRunBytes: number; priorRunBytes: number; crossPipelineBytes: number; unseenBytes: number; clippedPages: number }
  scans: Omit<SourceScan, 'cacheHits' | 'rechecks'> & { count: number }
  scansByKind?: Record<'empty' | 'fresh' | 'retry' | 'other', ScanBreakdown>
  /** New counters are sampled only where available, not backfilled as zero. */
  scanHints?: { since: string; count: number; cacheHits: number; rechecks: number }
}
export interface RecallCohort {
  anchorFromDay: string; anchorUntilDayExclusive: string
  eligibleTargets: number; observedTargets: number
  meanFirstReadDays: number | null
  /** Only when every target has an instrumented follow-up interval. */
  hints: { hintedTargets: number; hintedAndRead: number } | null
  knownGap: boolean
}
export interface RecallPathProfile {
  fromDay: string; throughDay: string; signalsSince: string; partial: boolean
  targets: number; hintOnly: number; readOnly: number; both: number; neither: number
  evidence: string
}
export interface ReflectionProfile {
  memoryReceipts: number; uniqueTargets: number; revisedTargets: number; repeatedRevisions: number
  writes: { created: number; updated: number; unchanged: number; unknown: number }
  decisionEvaluations: number; unanchoredReceipts: number
  recalledWithin7d: RecallCohort
  recalledWithin30d: RecallCohort
  logRecalledWithin7d: RecallCohort | null
  logRecalledWithin30d: RecallCohort | null
  wikiPath: RecallPathProfile; logPath: RecallPathProfile
  indexCoverage: 'complete' | 'partial'; evidence: string
}
export interface EncapsulationProfile {
  contextNotes?: number
  memoryReceipts?: number
  knowledge?: ReflectionProfile
  legacyUnconsumed?: number
  skillPath?: RecallPathProfile & { inPublicCatalogNow: number }
  lastDiscovery?: { at: string; eligible: number; offered: number }
  inputByOrigin: { reflectorLog: number; retainedLog: number; wikiSnapshot: number; wikiRevision: number; unknown: number }
  skillReceipts: number; uniqueSkillTargets: number; revisedTargets: number; repeatedRevisions: number
  unanchoredSkillReceipts: number
  recalledWithin7d: RecallCohort; recalledWithin30d: RecallCohort
  indexCoverage: 'complete' | 'partial'
  evidence: string
}
export interface AutomationProfile {
  featureId: string
  window: { from: string; asOf: string; timezone: 'UTC'; semantics: 'events_completed_in_window_runs_started_in_window' }
  frequency: AutomationFrequency
  period?: AutomationPeriod
  enabled?: boolean
  sessionMode?: 'existing' | 'fresh'
  scheduleActivity?: ScheduleActivity
  efficiency?: AutomationEfficiency
  learningOutcomes?: LearningReceipts
  learningBatches?: LearningBatches
  encapsulation?: EncapsulationProfile
  reflection?: ReflectionProfile
  /** Event-driven maintenance has no conversation, do not count it as a scheduled run. */
  contextReflection?: {
    enabled: boolean; running: number; storageFailuresSinceStart: number
    attempts: number; metered: number; inputTokens: number | null; outputTokens: number | null
    cachedTokens: number | null; cacheReports: number; notes: number; empty: number; failed: number
    cancelled: number; stale: number; recoveryAttempts: number; pending: number; parked: number; oldestPendingAt: string | null
    lastRecoveryCheck?: { at: string; examined: number; started: boolean; deferred: { sourceOrScope: number; busy: number; modelOrRoute: number } }
  }
  diary?: import('./reflection-diary-profile.ts').DiaryProfile
  /** Nonempty UTC start-date buckets only. First and last dates can be partial. */
  daily?: Array<{ date: string; runs: AutomationProfile['runs']; committedRuns?: number; learningOutcomes?: LearningReceipts }>
  runs: { total: number; completed: number; failed: number; partial: number; cancelled: number; running: number; unknown: number; full: number; delta: number }
  usage: AutomationUsageMetrics
  /** Independent of execution failure/cancellation; committed progress is never a success-rate rewrite. */
  executionOutcomes?: { completed:number; failed:number; cancelled:number; running:number; unknown:number }
  organizationOutcomes?: { completed:number; partial:number; running:number; unknown:number; committedRuns:number; patches:number; coveredCount:number }
  organizationScopes?: Partial<Record<'full' | 'delta', AutomationUsageMetrics>>
  coverage: 'complete' | 'partial' | 'unknown'
  limitations: string[]
}
export type AutomationProfilePolicy = (featureId: string) => AutomationFrequency | undefined
