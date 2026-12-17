import { isAutomationAttention } from '../../src/cron/contracts.ts'
import { scheduleNodeDelivery, supportsScheduleAttention } from '../../src/cron/delivery.ts'
import { isRecord } from './folders-sidebar.ts'
import { formatDateTime, formatNumber, t } from './i18n.ts'
import type { WorkflowDefinition, WorkflowRun, WorkflowSourceStatus } from './workflows.ts'

/** Use only exact units; unfamiliar schedules remain verbatim. No timezone is inferred. */
export function formatWorkflowSchedule(schedule: string): string {
  const once = /^at (\d{4}-\d\d-\d\dT\S+(?:Z|[+-]\d\d:?\d\d))$/.exec(schedule)
  if (once && Number.isFinite(Date.parse(once[1]!))) return t('Once at {time}', { time: once[1]! })
  const interval = /^every\s*(\d+)\s*(ms|s|m|h|d)$/i.exec(schedule.trim())
  if (interval) {
    const scales: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }
    const ms = Number(interval[1]) * scales[interval[2]!.toLowerCase()]!
    if (Number.isSafeInteger(ms) && ms > 0) {
      const units = [[86400000, 'Every {count} days'], [3600000, 'Every {count} hours'], [60000, 'Every {count} minutes'], [1000, 'Every {count} seconds'], [1, 'Every {count} milliseconds']] as const
      for (const [scale, key] of units) if (ms % scale === 0) return t(key, { count: ms / scale }, ms / scale)
    }
    return schedule
  }
  const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(schedule.trim())
  if (daily && Number(daily[1]) < 60 && Number(daily[2]) < 24) return t('Daily at {time}', { time: `${daily[2]!.padStart(2, '0')}:${daily[1]!.padStart(2, '0')}` })
  return schedule
}

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined
const limit = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? formatNumber(value) : undefined

function scheduleAction(definition: WorkflowDefinition) {
  if (definition.source.kind !== 'schedule') return
  const node = definition.nodes.find(node => node.kind === 'schedule-action')
  if (!isRecord(node?.job)) return
  const job = node.job
  // A host program is not a fresh model execution, even with a fresh context policy.
  const delivery = job.program || job.botWake ? undefined : scheduleNodeDelivery(node)
  return { job, delivery }
}

/** Never infer the result from an action label, a session link or today's configuration. */
export function scheduleOutcome(run: WorkflowRun): string | undefined {
  const action = scheduleAction(run.definition)
  if (!action) return
  if (run.status === 'retry' && run.error === 'action_failed') return t('Failed · retry pending')
  if (run.status !== 'completed') return
  if (run.output?.execution) return executionLabel(run.output.execution)
  if (action.delivery?.kind === 'session') {
    const event = action.job.event
    return isRecord(event) && isRecord(event.delivery) && event.delivery.urgency === 'debounce' ? t('Buffered') : t('Delivered')
  }
  if (action.delivery?.kind === 'automation') return t('Execution succeeded')
}

function executionLabel(execution: NonNullable<NonNullable<WorkflowRun['output']>['execution']>) {
  const labels = { delivered: 'Delivered', buffered: 'Buffered', completed: 'Execution succeeded', failed: 'Failed', timeout: 'Timed out', budget: 'Budget exhausted', cancelled: 'Cancelled' } as const
  return t(labels[execution])
}

const notificationReasons = new Set(['unchanged', 'comparison-save-failed', 'aborted', 'invalid-configuration', 'silent', 'condition',
  'missing-origin', 'missing-result', 'not-authorized', 'not-admitted', 'notification-error'])

export function scheduleRunDetails(run?: WorkflowRun) {
  const rows: { label: string; value: string }[] = []
  if (!run || !scheduleAction(run.definition)) return rows
  const { observation, output } = run
  const trigger = isRecord(observation) && isRecord(observation.data) ? observation.data.trigger : undefined
  if (trigger === 'manual' || trigger === 'trial') rows.push({ label: t('Trigger'), value: trigger === 'trial' ? t('Trial run') : t('Manual') })
  if (output?.execution && run.status !== 'completed') rows.push({ label: t('Execution'), value: executionLabel(output.execution) })
  if (output?.notification) {
    const { status, reason, sessionId } = output.notification
    const result = status === 'delivered' ? t('Delivered to inbox') : status === 'failed' ? t('Failed') : t('Skipped')
    rows.push({ label: t('Notification result'), value: [result, reason && notificationReasons.has(reason) ? reason : undefined, sessionId].filter(Boolean).join(' · ') })
  }
  return rows
}

/** Only current definitions receive live source data. Historical jobs retain their own settings. */
export function scheduleDetails(definition: WorkflowDefinition, source?: WorkflowSourceStatus) {
  const rows: { label: string; value: string }[] = []
  const action = scheduleAction(definition)
  if (!action) return rows
  const { job, delivery } = action
  const add = (label: string, value?: string) => { if (value) rows.push({ label, value }) }
  const schedule = text(job.schedule)
  add(t('Schedule'), schedule ? formatWorkflowSchedule(schedule) : t('Schedule not recorded'))
  const live = source?.kind === 'schedule' && source.id === definition.source.id ? source : undefined
  const zone = text(job.timezone) ?? live?.timezone ?? (/^every\s+\d+[smh]$/i.test(schedule ?? '') && !job.intervalAnchor && live?.timingKind !== 'interval' ? 'UTC' : undefined)
  if (text(job.intervalAnchor)) add(t('Interval anchor'), text(job.intervalAnchor))
  else if (schedule && !schedule.startsWith('at ') && live?.timingKind !== 'interval') add(t('Time zone'), zone ?? t('Server default'))
  if (live) {
    const next = live.nextAt
    let value = live.timingKind ? t('Not scheduled') : t('Unknown')
    if (!definition.enabled || !live.enabled) value = t('Paused')
    else if (next && Number.isFinite(new Date(next).getTime())) {
      try { value = formatDateTime(next, { dateStyle: 'medium', timeStyle: 'long', timeZone: zone ?? 'UTC' }) }
      catch { value = new Date(next).toISOString() } // Unsupported zone on the viewing device.
    }
    add(t('Next run'), value)
  }
  if (delivery) {
    const fixed = delivery.kind === 'session'
    add(t('Model'), fixed ? t('Set by target session') : text(job.model) ?? t('Inherited'))
    add(t('Reasoning effort'), fixed ? t('Set by target session') : text(job.reasoningEffort) ?? t('Inherited'))
    add(t('Workspace'), fixed ? t('Set by target session') : text(job.folderId))
  }
  if (delivery?.kind === 'automation' && supportsScheduleAttention(job) && isAutomationAttention(job.attention)) {
    const policies = { auto: 'Automatic', always: 'Always', 'on-failure': 'On failure', never: 'Never' } as const
    add(t('Attention policy'), t(policies[job.attention.mode]))
    if (job.attention.mode === 'auto') add(t('Attention criteria'), job.attention.criteria)
  }
  if (isRecord(job.notification)) {
    const { mode, sessionId } = job.notification
    const policies = { always: 'Always', 'on-success': 'On success', 'on-failure': 'On failure', 'on-change': 'On change', silent: 'Silent' } as const
    if (typeof mode === 'string' && Object.hasOwn(policies, mode)) {
      add(t('Notification policy'), t(policies[mode as keyof typeof policies]))
      if (mode !== 'silent') add(t('Notification target'), text(sessionId) ?? text(job.originSessionId))
    }
  }
  const limits = isRecord(job.executionLimits) ? job.executionLimits : undefined
  const timeout = limit(job.timeoutMs)
  if (timeout) add(t('Run timeout'), t('{value} ms', { value: timeout }))
  add(t('Maximum inference requests'), limit(job.maxInferenceRequests ?? limits?.inferenceRequests))
  add(t('Maximum tool calls'), limit(job.maxToolCalls ?? limits?.toolCalls))
  return rows
}
