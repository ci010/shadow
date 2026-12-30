import { z } from 'zod'
import type { SessionState } from './session-store.ts'
import type { SessionMessageInput, SessionTurnFact } from './input.ts'
import { createTaskLifecycle, transitionTaskLifecycle } from './task-lifecycle.ts'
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

/** Only compact review verdicts for the conversation, not task records or assignment content. */
export function teamReviewOutcomes(team: TeamState) {
  const outcomes: Record<string, 'passed' | 'changes' | 'blocked'> = {}
  let remaining = 100
  for (let i = team.history.length; i >= 0 && remaining; i--) {
    const task = i === team.history.length ? team.active : team.history[i]
    if (!task) continue
    for (const submission of task.submissions.toReversed()) {
      const turn = /#([0-9a-f]{12})$/.exec(submission.artifactRef)?.[1]
      if (!turn) continue
      const decision = task.workflow.decision
      const verdict = submission.revision < task.revision || task.activeRunId !== submission.runId ? 'changes'
        : task.workflow.terminal === 'passed' ? 'passed'
        : task.workflow.terminal === 'failed' && decision?.revision === submission.revision ? 'blocked' : undefined
      if (verdict) {
        outcomes[turn] = verdict
        if (!--remaining) break
      }
    }
  }
  return outcomes
}

interface TeamHost {
  states(): SessionState[]
  save(state: SessionState): Promise<void>
  send(worker: string, input: SessionMessageInput): Promise<void>
  notify(task: TeamTask, kind: 'review' | 'failed', content: string): Promise<void>
  cancel(worker: string, inputId: string): Promise<void>
  physical(state: SessionState): string
}

/** One active delegation per member, including while its submission awaits review.
 * Never hold the mutation lock over mailbox delivery or inference. */
export class TeamDelegations {
  constructor(private readonly host: TeamHost) {}
  private readonly tails = new Map<string, Promise<void>>()

  private async change<T>(state: SessionState, fn: (team: TeamState) => T): Promise<T> {
    const key = state.sessionId
    const prior = this.tails.get(key)
    const barrier = Promise.withResolvers<void>()
    this.tails.set(key, barrier.promise)
    try {
      await prior
      const old = state.team
      const next: TeamState = structuredClone(old ?? { queue: [], history: [] })
      const result = fn(next)
      state.team = next
      try { await this.host.save(state) } catch (error) { state.team = old; throw error }
      return structuredClone(result)
    } finally {
      barrier.resolve()
      if (this.tails.get(key) === barrier.promise) this.tails.delete(key)
    }
  }

  find(actor: string, id: string) {
    for (const state of this.host.states()) {
      if (!state.team || state.teamParentSessionId !== actor) continue
      const task = teamTasks(state.team).find(t => t.taskId === id && t.workerSessionId === state.sessionId && t.creatorSessionId === actor)
      if (task) return { state, task: structuredClone(task) }
    }
  }

  require(actor: string, id: string) {
    const result = this.find(actor, id)
    if (!result) throw new Error('Team task unavailable for this coordinator')
    return result
  }

  private start(team: TeamState, task = team.queue.shift()): TeamTask | undefined {
    if (!task) return
    const inputId = crypto.randomUUID()
    Object.assign(task, transitionTaskLifecycle(task, task.workerSessionId, { type: 'start_run', runId: inputId }))
    task.version++
    task.inputId = inputId
    team.active = task
    return task
  }

  private finish(team: TeamState, t: TeamTask, reason?: string) {
    Object.assign(t, transitionTaskLifecycle(t, t.creatorSessionId, reason ? { type: 'cancel' } : { type: 'close', revision: t.revision }))
    t.version++
    t.workflow.terminal = reason ? 'failed' : 'passed'
    if (reason) t.workflow.failure = reason
    team.history.push(t)
    if (team.active === t) {
      delete team.active
      return this.start(team)
    }
  }

  private async dispatch(state: SessionState, t?: TeamTask, changes?: string): Promise<void> {
    if (!t || !t.inputId || state.team?.active?.inputId !== t.inputId) return
    try {
      await this.host.send(t.workerSessionId, {
        id: t.inputId, kind: 'message', policy: 'queue', timestamp: new Date().toISOString(),
        source: { kind: 'session', sessionId: t.creatorSessionId },
        content: `Delegation ${t.taskId}. Use call for leaf work, not asynchronous delegation during this assignment. Finish with report({content, success}); no duplicate message.\n${t.workflow.assignment}`
          + (t.workflow.criteria ? `\nReview criteria: ${t.workflow.criteria}` : '') + (changes ? `\nRequested changes: ${changes}` : ''),
      })
    } catch (error) {
      await this.settle(state, { sessionId: state.sessionId, inputId: t.inputId, turnId: t.inputId, source: { kind: 'session', sessionId: t.creatorSessionId },
        status: 'failed', content: '', error: `Could not confirm delivery; inspect before retrying: ${String(error)}` })
    }
  }

  async enqueue(state: SessionState, id: string, assignment: string, maxRounds: number, criteria: string) {
    const next = await this.change(state, team => {
      if (teamTasks(team).some(t => t.taskId === id)) return
      const task: TeamTask = { ...createTaskLifecycle({ creatorSessionId: state.teamParentSessionId!, workerSessionId: state.sessionId }),
        taskId: id, version: 0, reportedRunIds: [], workflow: { mode: 'parent', maxRounds, criteria, assignment } }
      if (!team.active) return this.start(team, task)
      team.queue.push(task)
    })
    await this.dispatch(state, next)
  }

  async settle(state: SessionState, fact: SessionTurnFact) {
    if (state.team?.active?.inputId !== fact.inputId) return
    const update = await this.change(state, team => {
      const t = team.active
      if (!t || t.status !== 'working' || t.inputId !== fact.inputId) return
      if (fact.status !== 'completed' || !fact.reported || !fact.content.trim()) {
        const reason = fact.error || (fact.status === 'cancelled' ? 'Cancelled' : 'No explicit report received')
        const next = this.finish(team, t, reason)
        return { t, next, reason }
      }
      const artifactRef = `${this.host.physical(state)}#${fact.turnId}`
      Object.assign(t, transitionTaskLifecycle(t, state.sessionId, { type: 'submit', runId: fact.inputId, artifactRef }))
      t.version++
      t.workflow.submission = { revision: t.revision, content: fact.content, artifactRef }
      return { t }
    })
    if (!update) return
    const { t, reason, next } = update
    try {
      if (reason) await this.host.notify(t, 'failed', `Delegation ${t.taskId} failed: ${reason}`)
      else await this.requestReview(state, t)
    } finally { await this.dispatch(state, next) }
  }

  private async requestReview(state: SessionState, t: TeamTask) {
    const w = t.workflow
    if (w.delivered || !w.submission) return
    const text = `Review with task({action:"review", taskId:"${t.taskId}", revision:${t.revision}, outcome, content}).\nAssignment: ${w.assignment}\nCriteria: ${w.criteria}\nSubmission: ${w.submission.content}`
    try { await this.host.notify(t, 'review', text) }
    catch (error) {
      // Retry only the stable review event on recovery, never the worker's tools.
      console.error(`[team] Review delivery unconfirmed: ${t.taskId} revision ${t.revision}`, error)
      return
    }
    await this.change(state, team => {
      if (team.active?.taskId === t.taskId && team.active.inputId === t.inputId && team.active.status === 'in_review') team.active.workflow.delivered = true
    })
  }

  async review(actor: string, id: string, revision: number, outcome: 'pass' | 'changes_requested' | 'blocked', content: string) {
    const { state } = this.require(actor, id)
    const { task, next } = await this.change(state, team => {
      const task = team.active
      if (!task || task.taskId !== id || task.status !== 'in_review' || task.revision !== revision) throw new Error('Stale or duplicate review revision')
      if (!['pass', 'changes_requested', 'blocked'].includes(outcome) || (outcome !== 'pass' && !content.trim())) throw new Error('Review requires actionable content')
      task.workflow.decision = { revision, outcome, content }
      if (outcome === 'changes_requested' && revision < task.workflow.maxRounds) {
        Object.assign(task, transitionTaskLifecycle(task, actor, { type: 'request_changes', revision }))
        delete task.workflow.decision
        delete task.workflow.delivered
        delete task.workflow.submission
        return { task, next: this.start(team, task) }
      }
      const reason = outcome === 'blocked' ? content : outcome === 'changes_requested' ? 'Review round budget exhausted' : undefined
      // The coordinator is both reviewer and recipient: the verdict receipt delivers the result once.
      return { task, next: this.finish(team, task, reason) }
    })
    await this.dispatch(state, next, next?.taskId === id ? content : undefined)
    return task
  }

  async cancel(actor: string, id: string) {
    const { state, task } = this.require(actor, id)
    if (task.workflow.terminal) return task.status
    if (task.inputId && task.status === 'working') await this.host.cancel(state.sessionId, task.inputId)
    const result = await this.change(state, team => {
      const t = team.active?.taskId === id ? team.active : team.queue.find(item => item.taskId === id)
      if (!t) return { status: team.history.find(item => item.taskId === id)?.status }
      if (t.inputId !== task.inputId) throw new Error('Task run changed; inspect before cancelling')
      team.queue = team.queue.filter(item => item !== t)
      return { status: 'cancelled', next: this.finish(team, t, 'Cancelled by coordinator') }
    })
    await this.dispatch(state, result.next)
    return result.status
  }

  async recover(state: SessionState) {
    const task = state.team?.active
    if (task?.status === 'in_review') return this.requestReview(state, task)
    if (task?.status !== 'working' || !task.inputId) return
    // Never replay a possibly effectful input on restart.
    await this.settle(state, { sessionId: state.sessionId, inputId: task.inputId, turnId: task.inputId, source: { kind: 'session', sessionId: task.creatorSessionId },
      status: 'failed', content: '', error: 'Interrupted by restart. Inspect effects before delegating again.' })
  }
}
