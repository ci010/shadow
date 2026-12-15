/** Public, aggregate-only telemetry. No prompts, errors, session IDs or model configuration. */
export interface AutomationFrequency {
  kind: 'event' | 'poll' | 'schedule' | 'unknown'
  description: string
  scope: 'current_runtime' | 'configured_job' | 'historical_unknown'
  intervalMs?: number
  schedule?: string
  organizer?: {
    registered: boolean; enabled: boolean; running: boolean; pendingRuns: number
    lastCheckedAt?: string; nextAutomaticAt?: string
    lastAutomaticError?: 'organization_delta_check_failed' | 'organization_execution_failed'
    preflight?: { candidates: number; eligible: number; unchanged: number; busy: number; cooling: number; atCapacity: number; hierarchyPending: boolean }
  }
}
export type { UsageMetrics as AutomationUsageMetrics } from '../sessions/profile-contract.ts'
import type { UsageMetrics as AutomationUsageMetrics } from '../sessions/profile-contract.ts'
export interface AutomationProfile {
  featureId: string
  window: { from: string; asOf: string; timezone: 'UTC'; semantics: 'events_completed_in_window_runs_started_in_window' }
  frequency: AutomationFrequency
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
