import type { ReasoningEffort } from '../agent/llm-config.ts'
import type { BotWake } from '../bots/host-contract.ts'
import type { WorkdirRefV2 } from '../sessions/locality.ts'
import type { AutomationAttention, CronContextMode } from './contracts.ts'
import type { CronEventPayload, CronEventTarget } from './events.ts'
import type { WorkDispatchConfig } from './work-dispatch-contract.ts'

/** Data and shape checks only. Scheduling, authority and delivery are host operations. */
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

export function cronContextMode(job: CronJobDef): CronContextMode {
  return job.session ?? 'existing'
}

const modes = ['always', 'on-success', 'on-failure', 'on-change', 'silent'] as const
export type ResultNotification = { mode: typeof modes[number]; sessionId?: string }

export const validNotificationSessionId = (id: unknown): id is string => typeof id === 'string' && !!id && id === id.trim() && !/[\x00-\x1f\x7f]/.test(id)

export function isResultNotification(value: unknown): value is ResultNotification {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { mode, sessionId } = value as ResultNotification
  return Object.hasOwn(value, 'mode') && modes.includes(mode)
    && Object.keys(value).every(key => key === 'mode' || key === 'sessionId')
    && (sessionId === undefined || (mode !== 'silent' && validNotificationSessionId(sessionId)))
}
