import type { MessageContext } from '../bus/events.ts'
import type { MemoryAccess } from '../memory/contracts.ts'
import type { ExecutionMode } from './execution-mode.ts'
import type { SessionState } from './session-store.ts'

/** Legacy durable sessions omit mode; execution itself treats that as session. */
export function isOwnerSession(state: SessionState | null | undefined, projectId: string): boolean {
  return !!state && state.projectId === projectId && (state.mode ?? 'session') === 'session' &&
    !state.parentSessionId && !state.parent && !state.automation && !state.statePersistence && state.sessionId.startsWith('web:')
}

/** Only host-supplied turn facts are consulted here. The policy never invokes a tool. */
interface OwnerContext extends Pick<MessageContext, 'channel' | 'admin' | 'isGroup' | 'channelAddress'> {
  sessionId: string
  inputSource?: 'user' | 'session' | 'event'
  tools?: { readonly executionMode: ExecutionMode | undefined }
  memoryAccess?: MemoryAccess
}

function isPrivateWebSession(context: OwnerContext): boolean {
  return context.sessionId.startsWith('web:') && context.channel === 'web' &&
    context.isGroup !== true && context.channelAddress === undefined && !context.memoryAccess &&
    (context.tools === undefined || context.tools.executionMode === 'session')
}

/** Only direct administrator turns in private Web sessions may manage Project capabilities. */
export function isDirectOwnerTurn(context: OwnerContext): boolean {
  return isPrivateWebSession(context) && context.inputSource === 'user' && context.admin === true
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
  const seen = new Set<string>()
  let id = sessionId
  while (!seen.has(id)) {
    seen.add(id)
    const state = lookup(id)
    if (!state || state.sessionId !== id || state.projectId !== projectId || state.automation ||
      state.statePersistence || state.serviceGeneration || state.channelBoundary || state.channelSource) return
    if (!state.parentSessionId) return isOwnerSession(state, projectId) ? id : undefined
    if (!['call', 'task'].includes(state.mode ?? '') ||
      !['virtual:', 'task:', 'call:'].some(prefix => id.startsWith(prefix))) return
    id = state.parentSessionId
  }
}
