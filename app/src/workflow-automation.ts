import { reflectionId, retiredDiaryId, type AutomationSummary } from './automations.ts'
import type { WorkflowDefinition } from './workflows.ts'
import { scheduleNodeDelivery } from '../../src/cron/delivery.ts'

// Keep these definitions in the sync snapshot for deltas and read-only audit links.
export function retiredLearningWorkflow(id: string): boolean {
  return id === `schedule:${reflectionId}` || id === `schedule:${retiredDiaryId}`
}

export function activeWorkflowDefinitions(definitions: readonly WorkflowDefinition[]) {
  return definitions.filter(flow => !retiredLearningWorkflow(flow.id))
}

/** Existing-session schedules have no fresh automation catalog entry. Require the
 * current host definition, its source and its admitted job to agree. */
export function existingScheduleId(definition: WorkflowDefinition, jobs: readonly AutomationSummary[]): string | undefined {
  const { id, source, nodes } = definition
  const jobId = source.id
  if (retiredLearningWorkflow(id) || source.kind !== 'schedule' || id !== `schedule:${jobId}` || nodes.length !== 1
    || !jobId.trim() || jobId === '.' || jobId === '..' || jobId.length > 128 || /[\u0000-\u001f\u007f]/.test(jobId)) return
  const node = nodes[0]!
  const job = node.job as Record<string, unknown> | undefined
  if (scheduleNodeDelivery(node)?.kind !== 'session' || job?.id !== jobId || job.program || job.botWake) return
  if (jobs.some(item => automationWorkflowId(item) === id || item.id === jobId && automationWorkflowId(item))) return
  return jobId
}

/** Catalog identity, not titles, run-session targets or a recent-runs approximation. */
export function automationWorkflowId(job: AutomationSummary): string | undefined {
  if (job.id === reflectionId || job.id === retiredDiaryId || retiredLearningWorkflow(job.workflow?.id ?? '')) return
  return job.workflow?.id ?? (job.id === 'system:work-organizer' ? 'internal:work-organizer' : undefined)
}

/** Ambiguous associations are unavailable rather than silently mixing profiles. */
export function workflowAutomation(jobs: readonly AutomationSummary[], workflowId: string): AutomationSummary | undefined {
  if (!workflowId) return undefined
  const matches = jobs.filter(job => automationWorkflowId(job) === workflowId)
  return matches.length === 1 ? matches[0] : undefined
}
