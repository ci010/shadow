import { CronAddTool, type ScheduleAgentResolver } from '../tools/cron.ts'
import { canManageSchedule } from '../cron/schedule-owner.ts'
import type { CronService } from '../cron/service.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { WorkflowRuntime } from './runtime.ts'
import type { WorkflowAuthorAdapters } from './management.ts'

/** Serialize admission through source save and definition publication, never through model execution. */
export function scheduleAuthoring(workflows: WorkflowRuntime, cron: CronService, sessions: SessionManager, resolveAgent: ScheduleAgentResolver): WorkflowAuthorAdapters['schedule'] {
  const author = new CronAddTool(cron, sessions, resolveAgent)
  let tail: Promise<unknown> = Promise.resolve()
  return (action, input, context) => {
    const operation = tail.then(async () => {
      context.signal.throwIfAborted()
      if (context.inputSource !== 'user' || context.projectId !== workflows.projectId) throw new Error('Schedule management requires direct user input in this Project')
      const { id, expectedRevision, ...configuration } = input
      const preview = action === 'schedule-preview'
      const create = action === 'schedule-create' || (preview && id === undefined)
      // Pause/resume and other controls can advance the revision during catalog or workspace I/O.
      const checkAccess = () => {
        workflows.authorize(context.sessionId)
        if (create) {
          if (id !== undefined || expectedRevision !== undefined) throw new Error('Create generates a fresh schedule identity')
          return
        }
        if (typeof id !== 'string' || !id.trim() || !Number.isInteger(expectedRevision)) throw new Error('Schedule id and expectedRevision required')
        const definition = workflows.snapshot(context.sessionId).definitions.find(d => d.id === `schedule:${id}`)
        const job = cron.listJobs().find(j => j.id === id)
        if (!definition?.owner || definition.revision !== expectedRevision || definition.owner !== (job?.originSessionId ?? job?.target?.sessionId) ||
          !canManageSchedule(sessions, context, job)) throw new Error('Schedule ownership or revision conflict')
        return id
      }
      const jobId = checkAccess()
      if (jobId && (action === 'pause' || action === 'resume')) {
        if (Object.keys(configuration).length || !await cron.setJobEnabled(jobId, action === 'resume')) throw new Error('Schedule is not editable')
        const flow = 'schedule:' + jobId
        workflows.manage(flow, action)
        const revision = workflows.snapshot(context.sessionId).definitions.find(d => d.id === flow)?.revision
        return { saved: true, id: flow, action, revision }
      }
      if (jobId && (action === 'schedule-remove' || action === 'schedule-run' || action === 'schedule-trial')) {
        if (Object.keys(configuration).length) throw new Error('Action accepts only id and expectedRevision')
        if (action !== 'schedule-remove') return cron.triggerUserJob(jobId, context.signal, action === 'schedule-trial')
        if (!cron.removeJob(jobId)) throw new Error('Schedule cannot be removed')
        await cron.flush()
        workflows.manage(`schedule:${jobId}`, 'pause')
        return { removed: jobId }
      }
      if (action === 'schedule-update' && !Object.keys(configuration).length) throw new Error('Schedule patch required')
      const result = await author.saveDetailed(configuration, context, jobId, checkAccess, preview)
      if (typeof result === 'string') throw new Error(result)
      if (preview) {
        const enabled = !jobId || (workflows.enabled('schedule:' + jobId) === true && cron.listJobs().find(j => j.id === jobId)?.enabled !== false)
        return { ...result, enabled, preview: enabled ? result.preview : { ...result.preview, nextRuns: [], ifEnabled: result.preview.nextRuns } }
      }
      const definitions = workflows.snapshot(context.sessionId).definitions.filter(d => d.source.kind === 'schedule' &&
        (d.owner === context.sessionId || d.source.id === result.id))
      return { ...result, revision: definitions.find(d => d.id === `schedule:${result.id}`)?.revision, definitions }
    })
    tail = operation.then(() => undefined, () => undefined)
    return operation
  }
}
