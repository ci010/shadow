import { delegationOwner } from './execution-scope.ts'
import type { SessionState } from './session-store.ts'
import type { SessionInput } from './input.ts'

export const TEAM_READ_ONLY = 'This team member is read-only. Send instructions to its coordinator instead.'

/** Slash commands enter before mailbox delivery. Resume is a user-originated
 * event, not a channel message. Neither may start a turn on a member. */
export function allowsTeamInput(state: SessionState | undefined, input: SessionInput): boolean {
  if (!state?.teamParentSessionId) return true
  if (input.kind === 'control') return input.command.type === 'cancel'
  return input.source.kind === 'session' || (input.source.kind === 'event' && input.source.source !== 'user')
}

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
