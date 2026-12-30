import { parseTeamState, teamTasks, type TeamState } from './team.ts'

/** A queued task cannot choose a different sender or recipient during recovery. */
export function parseStoredTeam(sessionId: string, state: {
  mode?: unknown; teamParentSessionId?: unknown; team?: unknown
}): TeamState | undefined {
  const parent = state.teamParentSessionId
  if (parent !== undefined && (parent === sessionId || (state.mode !== undefined && state.mode !== 'session'))) {
    throw new TypeError('Invalid team parent for session')
  }
  if (state.team === undefined) return undefined
  const team = parseTeamState(state.team)
  if (!parent || teamTasks(team).some(t => t.creatorSessionId !== parent || t.workerSessionId !== sessionId)) {
    throw new TypeError('Team delegation does not belong to this member')
  }
  return team
}
