import type { LEARNING_AUTOMATIONS } from '../../cron/contracts.ts'

export interface LearningPipelineStatus {
  intervalMs: number
  pending: boolean
  dispatching: boolean
  lastStartedAt?: string
  lastCheckedAt?: string
  /** Dispatch acceptance, not completion of the resulting agent session. */
  lastDispatchedAt?: string
  lastError?: string
  paused?: string
  retryAt?: string
}

export interface LearningStatus {
  projectId: string
  enabled: boolean
  stopped: boolean
  pipelines: Record<keyof typeof LEARNING_AUTOMATIONS, LearningPipelineStatus>
}
