import { z } from 'zod'
import { parseTaskRecord, type TaskRecord } from './task-record.ts'

/** A member is a normal conversation. Each delegation owns its review and run identities. */
export interface TeamTask extends TaskRecord {
  taskId: string
  inputId?: string
  workflow: NonNullable<TaskRecord['workflow']>
}
export interface TeamState {
  active?: TeamTask
  queue: TeamTask[]
  history: TeamTask[]
}
export function teamTasks(team: TeamState): TeamTask[] {
  return [...(team.active ? [team.active] : []), ...team.queue, ...team.history]
}
export function parseTeamState(value: unknown): TeamState {
  const task = z.unknown().transform(raw => {
    const t = parseTaskRecord(raw) as TeamTask
    if (!/^team:[a-f0-9]{64}$/.test(t.taskId) || t.workflow?.mode !== 'parent' || t.creatorSessionId === t.workerSessionId
      || (t.inputId !== undefined && (!t.inputId || typeof t.inputId !== 'string' || t.activeRunId !== t.inputId))) throw new Error('Invalid team delegation')
    return t
  })
  const team = z.object({ active: task.optional(), queue: z.array(task), history: z.array(task) }).strict().parse(value)
  const ids = new Set<string>()
  for (const t of teamTasks(team)) {
    if (ids.has(t.taskId)) throw new Error('Duplicate team task')
    ids.add(t.taskId)
  }
  if ((team.active && (!team.active.inputId || !['working','in_review'].includes(team.active.status)))
    || team.queue.some(t => t.inputId || t.status !== 'working') || team.history.some(t => !['cancelled','closed'].includes(t.status))) throw new Error('Invalid team queue')
  return team
}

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
