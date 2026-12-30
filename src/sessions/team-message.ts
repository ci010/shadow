import { delegationOwner } from './execution-scope.ts'
import type { SessionState } from './session-store.ts'

/** Additional boundary only; Project access, call isolation and task status still apply. */
export function allowsTeamMessage(source: SessionState | null | undefined, target: SessionState | null | undefined): boolean {
  if (!source?.teamParentSessionId && !target?.teamParentSessionId) return true
  if (!source || !target) return false
  // Self-scheduling is not a peer message. Creation provenance and context forks
  // never establish authority, even on a migrated legacy topic.
  return source.sessionId === target.sessionId
    || source.teamParentSessionId === target.sessionId || target.teamParentSessionId === source.sessionId
    || delegationOwner(source) === target.sessionId || delegationOwner(target) === source.sessionId
}
