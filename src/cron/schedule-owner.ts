import { FILESYSTEM_READ_OPERATION } from '../execution/capability-filesystem.ts'
import { DEVICE_HOME_WORKDIR } from '../execution/device-home.ts'
import { isManagedWorkdir } from '../execution/managed-workdir.ts'
import { localFolderWorkdirRef, LOCAL_NODE_ID, type WorkdirRefV2 } from '../sessions/locality.ts'
import { isDirectOwnerTurn, isOwnerSession } from '../sessions/owner-policy.ts'
import type { ScheduledSessions, SessionReader } from '../sessions/ports.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { CronJobDef } from './job.ts'

/** Use the current Project's registered selector and live operation checks. Never persist
 * a display path, a device home, the author's session root or an executor. */
export async function resolveScheduleWorkspace(context: ExecutionContext, selector: string): Promise<{ folderId: string; workdir: WorkdirRefV2 }> {
  context.signal.throwIfAborted()
  const workspace = selector.trim()
  if (!context.projectId || !context.resolveToolTarget || !workspace || workspace.startsWith('device:')) {
    throw new Error('A registered Project workspace is required for fresh execution')
  }
  const target = await context.resolveToolTarget(workspace, FILESYSTEM_READ_OPERATION)
  context.signal.throwIfAborted()
  const { folderId, nodeId, workdirId } = target.fileChangeTarget
  if (!folderId || !nodeId || !workdirId || target.layerfsWorkdir || workdirId === DEVICE_HOME_WORKDIR || isManagedWorkdir(workdirId)) {
    throw new Error('Expected a registered local or Child workspace')
  }
  if (nodeId === LOCAL_NODE_ID) {
    const workdir = localFolderWorkdirRef(folderId)
    if (!target.cwd || target.remoteWorkdir || workdir.workdirId !== workdirId) throw new Error('Local workspace identity mismatch')
    return { folderId, workdir }
  }
  if (target.cwd !== undefined || target.remoteWorkdir?.nodeId !== nodeId || target.remoteWorkdir.workdirId !== workdirId) {
    throw new Error('Child workspace identity mismatch; no Main fallback')
  }
  return { folderId, workdir: { version: 2, nodeId, workdirId } }
}

type ScheduleLocality = Pick<CronJobDef, 'folderId' | 'workdir' | 'initiativeId'>

/** Session data belongs to the new run. Only a registered workspace can outlive
 * its author. An unbound Child cannot silently change devices to a Main run. */
export function independentScheduleLocality({ folderId, workdir, initiativeId }: ScheduleLocality): ScheduleLocality {
  const scope = initiativeId ? { initiativeId } : {}
  if (!folderId && (!workdir || (workdir.nodeId === LOCAL_NODE_ID && workdir.workdirId.startsWith('managed-session-v1:')))) return scope
  if (!folderId || !workdir || isManagedWorkdir(workdir.workdirId) || workdir.workdirId === DEVICE_HOME_WORKDIR ||
    (workdir.nodeId === LOCAL_NODE_ID && workdir.workdirId !== localFolderWorkdirRef(folderId).workdirId)) {
    throw new Error('Fresh execution requires a registered workspace for this workdir; no Main fallback')
  }
  return { ...scope, folderId, workdir: { ...workdir } }
}

type OwnerSessions = Pick<SessionReader, 'getSessionState' | 'isManagedConversation'>
type ScheduleContext = Pick<ExecutionContext, 'sessionId'> & Partial<ExecutionContext>

function privateOwner(sessions: OwnerSessions, id: string, projectId: string): boolean {
  const state = sessions.getSessionState(id)
  return !!state && state.sessionId === id && isOwnerSession(state, projectId) && !state.channelBoundary &&
    !state.channelSource && !state.serviceGeneration && !state.automaticWork && !sessions.isManagedConversation(id)
}

/** Only host-authenticated private Web input may stamp a transferable Project owner. */
export function scheduleOwnerProject(sessions: OwnerSessions | undefined, context: ScheduleContext): string | undefined {
  if (!sessions || !context.projectId || context.channel !== 'web' || !isDirectOwnerTurn({ ...context, channel: context.channel })) return
  if (privateOwner(sessions, context.sessionId, context.projectId)) return context.projectId
}

/** Called after Workflow authorization. An origin id alone is not proof of ownership
 * once its session disappears. Legacy jobs can still use a live owner record. */
export function canManageSchedule(sessions: OwnerSessions & Pick<ScheduledSessions, 'assertCanScheduleSession'> | undefined,
  context: ScheduleContext, job: CronJobDef | undefined): boolean {
  if (!job || job.program || job.botWake || job.executionLimits || job.source === 'learning' || !job.task ||
    (job.event && (job.event.type !== 'cron-tick' || job.event.source !== 'cron' || job.event.meta)) ||
    (job.ownerProjectId !== undefined && job.ownerProjectId !== context.projectId)) return false
  const origin = job.originSessionId ?? job.target?.sessionId
  if (!origin) return false
  if (origin === context.sessionId) return true
  const projectId = scheduleOwnerProject(sessions, context)
  if (!sessions || !projectId || !job.originSessionId || (job.independent && job.ownerProjectId !== projectId)) return false
  if (!sessions.getSessionState(origin)) {
    return origin.startsWith('web:') && job.session === 'fresh' && job.independent === true
  }
  if (!privateOwner(sessions, origin, projectId)) return false
  if (job.session === 'fresh') return true
  if (!job.target) return false
  try {
    sessions.assertCanScheduleSession(context.sessionId, job.target.sessionId)
    return true
  } catch { return false }
}
