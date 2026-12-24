import type { ExecutionContext } from '../tools/context.ts'
import type { SessionState } from './session-store.ts'
import { teamActor, teamMemberSession, teamOwner } from '../identity/team.ts'

export function isOwnerSession(state: SessionState | null | undefined, projectId: string): boolean {
  // Even the initial member's HTTPS request is not a local owner credential.
  return !!state && isPrivateWebConversation(state, projectId) && !teamActor() && !teamMemberSession(projectId, state.sessionId)
}

/** Structural eligibility for personal features is independent of owner authority. */
export function isPrivateWebConversation(state: SessionState | null | undefined, projectId: string): boolean {
  return !!state && state.projectId === projectId && (state.mode ?? 'session') === 'session' &&
    !state.parentSessionId && !state.parent && !state.automation && !state.statePersistence && state.sessionId.startsWith('web:')
}

type OwnerContext = Pick<ExecutionContext, 'sessionId' | 'channel' | 'inputSource' | 'admin' | 'isGroup' | 'channelAddress'> & Partial<Pick<ExecutionContext, 'tools' | 'memoryAccess'>>

function isPrivateWebSession(context: OwnerContext): boolean {
  return context.sessionId.startsWith('web:') && context.channel === 'web' &&
    context.isGroup !== true && context.channelAddress === undefined && !context.memoryAccess &&
    (context.tools === undefined || context.tools.executionMode === 'session')
}

/** Only direct administrator turns in private Web sessions may manage Project capabilities. */
export function isDirectOwnerTurn(context: OwnerContext): boolean {
  return isPrivateWebSession(context) && context.inputSource === 'user' && context.admin === true && !teamActor()
}

/** BOT control-plane ownership only. Resolve structural lineage from host records,
 * never from tool arguments, input-source/admin bits, or historical fork parents.
 * Other capabilities intentionally retain isDirectOwnerTurn's stricter policy.
 */
export function botWebExecutionOwner(
  sessionId: string, projectId: string,
  lookup: (id: string) => SessionState | null | undefined,
): string | undefined {
  const seen = new Set<string>()
  let id = sessionId
  while (!seen.has(id)) {
    seen.add(id)
    const state = lookup(id)
    if (!state || state.sessionId !== id || state.projectId !== projectId || state.automation || state.statePersistence || state.serviceGeneration || state.channelBoundary || state.channelSource) return
    if (!state.parentSessionId) return isOwnerSession(state, projectId) ? id : undefined
    // Only host-owned execution lineage conveys authority; workspaceRoot and
    // fork snapshots do not. Channel/Service sessions cannot borrow a Web parent.
    if (!['web:', 'virtual:', 'task:', 'call:'].some(prefix => id.startsWith(prefix))) return
    id = state.parentSessionId
  }
}

/** Device execution only: background continuations and controlled call/task
 * children retain the private Web owner's authority. Resolve every hop from
 * host records; fork ancestry and model-supplied context are not credentials.
 * Actual Child admission, operation support and home opt-in remain separate.
 */
export function deviceWebExecutionOwner(
  sessionId: string, projectId: string,
  lookup: (id: string) => SessionState | null | undefined,
): string | undefined {
  const root = deviceWebRoot(sessionId, projectId, lookup)
  return root && isOwnerSession(root, projectId) ? root.sessionId : undefined
}

/** Member lineage grants read-only device summaries, never owner execution. */
export function deviceMemberViewer(
  sessionId: string, projectId: string,
  lookup: (id: string) => SessionState | null | undefined,
): boolean {
  const root = deviceWebRoot(sessionId, projectId, lookup)
  if (!root || !isPrivateWebConversation(root, projectId)) return false
  if (teamMemberSession(projectId, root.sessionId)) return true
  // A migrated Child can still use its owner's older personal conversations.
  // This never grants local owner execution to the remote actor.
  const actor = teamActor()
  return !!actor && actor === teamOwner(projectId, root.sessionId)
}

function deviceWebRoot(
  sessionId: string, projectId: string,
  lookup: (id: string) => SessionState | null | undefined,
): SessionState | undefined {
  const seen = new Set<string>()
  let id = sessionId
  while (!seen.has(id)) {
    seen.add(id)
    const state = lookup(id)
    if (!state || state.sessionId !== id || state.projectId !== projectId || state.automation ||
      state.statePersistence || state.serviceGeneration || state.channelBoundary || state.channelSource) return
    if (!state.parentSessionId) return state
    if (!['call', 'task'].includes(state.mode ?? '') ||
      !['virtual:', 'task:', 'call:'].some(prefix => id.startsWith(prefix))) return
    id = state.parentSessionId
  }
}
