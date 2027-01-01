import type { SystemEvent } from '../events/types.ts'
import type { SessionInput, SessionMessageInput, SessionTurnFact } from './input.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionParent, SessionState, SessionStore } from './session-store.ts'
import { createTaskLifecycle, transitionTaskLifecycle, type TaskLifecycleAction } from './task-lifecycle.ts'
import { parseTaskRecord, type TaskRecord } from './task-record.ts'

export interface TaskHost {
  projectId?: string
  store: Pick<SessionStore, 'saveState' | 'readSessionLog'>
  state(id: string): SessionState | undefined
  stopped(): boolean
  deleting(id: string): boolean
  active(id: string): boolean
  preparing(id: string): boolean
  cancel(id: string): void
  resetAdmission(id: string): void
  locked<T>(id: string, run: () => Promise<T>): Promise<T>
  changed(id: string): void
  emit(event: Omit<SystemEvent, 'timestamp'>): Promise<void>
  buildReviewer(id: string, parent: SessionParent, fields: Pick<SessionState,
    'agentType' | 'parentSessionId' | 'description' | 'workspaceRoot' | 'workdir' | 'folderId' | 'workPolicy'> & { mode: 'task' }): Promise<void>
  deliver(id: string, input: SessionMessageInput): Promise<unknown>
  settleTeam(state: SessionState, fact: SessionTurnFact): Promise<void>
  afterReport(): void
}

/** Local task reports and managed review. The host owns live sessions, locks and admission. */
export class TaskCoordinator {
  private readonly reporting = new Map<string, Promise<void>>()
  private readonly completionEvents = new Map<string, { sourceId: string; targetId: string }>()
  private readonly taskRunInputs = new WeakSet<SessionInput>()
  // Only workflow bindings route receipts. A manual reviewer grant is not a routing address.
  // Preserve first-match order even for duplicate bindings in legacy state.
  private readonly workers = new Map<string, Set<string>>()

  constructor(private readonly host: TaskHost) {}

  get busy() { return this.reporting.size > 0 }
  pending(id: string) { return this.reporting.get(id) }
  async settled() { await Promise.allSettled(this.reporting.values()) }
  isRunInput(input: SessionInput) { return this.taskRunInputs.has(input) }
  completion(eventId: string) { return this.completionEvents.get(eventId) }

  private track(id: string, report: Promise<void>, retryAutomations = false): Promise<void> {
    this.reporting.set(id, report)
    const clear = () => { if (this.reporting.get(id) === report) this.reporting.delete(id) }
    void report.then(() => {
      clear()
      if (retryAutomations) this.host.afterReport()
    }, clear)
    return report
  }

  /** Replace only after persistence succeeds. Keep terminal bindings to suppress late reports. */
  replaceBinding(id: string, before?: TaskRecord, after?: TaskRecord) {
    const old = before?.workflow?.reviewerSessionId
    const next = after?.workflow?.reviewerSessionId
    if (old === next) return
    if (old) {
      const ids = this.workers.get(old)
      ids?.delete(id)
      if (!ids?.size) this.workers.delete(old)
    }
    if (next) {
      const ids = this.workers.get(next) ?? new Set<string>()
      ids.add(id)
      this.workers.set(next, ids)
    }
  }

  private reviewOwner(reviewerId: string) {
    const ids = this.workers.get(reviewerId)
    if (!ids) return
    for (const id of ids) {
      const owner = this.host.state(id)
      if (owner?.task?.workflow?.reviewerSessionId === reviewerId) return owner
    }
  }

  async recover(states: SessionState[], historyConflict: (id: string) => string | undefined) {
    this.workers.clear()
    for (const state of states) this.replaceBinding(state.sessionId, undefined, state.task)
    for (const state of states) {
      if (state.mode !== 'task' || state.completionReported || !state.lastActivityAt || !state.reportTo) continue
      if (historyConflict(state.sessionId)) continue
      if (state.task?.workflow) {
        const w = state.task.workflow
        if (!w.terminal && !(w.mode === 'parent' && state.task.status === 'in_review' && !w.decision)) await this.failTaskReview(state, 'Workflow interrupted by process restart; no automatic write replay.')
        continue
      }
      if (this.reviewOwner(state.sessionId)) continue
      let fact: SessionTurnFact | undefined
      for await (const record of this.host.store.readSessionLog(physicalSessionId(state))) {
        if (record.execution_receipt) {
          const receipt = record.execution_receipt as SessionTurnFact
          if (!state.task || receipt.runId === state.task.activeRunId) fact = receipt
        }
      }
      if (!fact && state.executionStatus === 'cancelled') {
        fact = {
          sessionId: state.sessionId, turnId: state.executionId ?? state.sessionId,
          inputId: state.executionKey ?? state.sessionId,
          source: { kind: 'session', sessionId: state.parentSessionId ?? state.parent?.id ?? state.sessionId },
          status: 'cancelled', content: '', error: 'Execution interrupted by process restart.',
          ...(state.task ? { runId: state.task.activeRunId } : {}),
        }
      }
      if (fact) await this.reportCompletion(fact)
    }
  }

  private async persist(state: SessionState, patch: Partial<SessionState> & { task: TaskRecord }) {
    await this.host.store.saveState(state.sessionId, { ...state, ...patch })
    if (this.host.state(state.sessionId) === state) this.replaceBinding(state.sessionId, state.task, patch.task)
    Object.assign(state, patch)
  }

  initialize(state: SessionState, ownerId?: string): void {
    if (state.mode !== 'task' || !ownerId || state.automation || state.statePersistence) return
    state.task = {
      ...createTaskLifecycle({ creatorSessionId: ownerId, workerSessionId: state.sessionId }),
      version: 0, reportedRunIds: [],
    }
  }

  /** Admission already holds the session lock and checked for a pending local task. */
  startRun(state: SessionState): Promise<void> {
    const task = state.task!
    const next = transitionTaskLifecycle(task, state.sessionId, { type: 'start_run', runId: crypto.randomUUID() })
    return this.persist(state, { task: { ...next, version: task.version + 1, reportedRunIds: task.reportedRunIds } })
  }

  /** Called at creation, before admission; no Work lifecycle mutations. */
  async configureTaskReview(sessionId: string, assignment: string, review: { mode: 'parent' | 'agent'; agentType?: string; maxRounds: number; criteria: string }): Promise<void> {
    const state = this.host.state(sessionId)
    if (!state?.task || state.executionStatus !== 'pending') throw new Error('Review policy requires a fresh local task')
    const task = parseTaskRecord({ ...state.task, workflow: { ...review, assignment } })
    await this.persist(state, { task })
  }

  private async saveReviewTask(state: SessionState, task: TaskRecord): Promise<void> {
    await this.persist(state, { task, completed: task.status === 'closed' })
  }

  /** Structured verdict only. A reviewer final is not a verdict. */
  async reviewTask(actorId: string, workerId: string, revision: number, outcome: 'pass' | 'changes_requested' | 'blocked', content: string): Promise<TaskRecord> {
    const result = await this.host.locked(workerId, async () => {
      const state = this.host.state(workerId)
      const task = state?.task
      const w = task?.workflow
      if (!task || !w || !this.host.state(actorId) || this.host.stopped()) throw new Error('Review workflow unavailable')
      if (actorId === workerId || actorId !== (w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId)) throw new Error('Review authority denied')
      if (task.status !== 'in_review' || w.terminal || w.decision || revision !== task.revision) throw new Error('Stale or duplicate review revision')
      if (!['pass', 'changes_requested', 'blocked'].includes(outcome) || typeof content !== 'string' || (outcome !== 'pass' && !content.trim())) throw new Error('Review outcome requires actionable content')
      const next = { ...task, version: task.version + 1, workflow: { ...w, decision: { revision, outcome, content } } }
      await this.saveReviewTask(state, next)
      return structuredClone(next)
    })
    // Agent verdicts are applied after the independent review run settles.
    if (result.workflow!.mode === 'parent') await this.advanceTaskReview(this.host.state(workerId)!)
    return result
  }

  // A parent can read and decide a submission while its notification waits behind
  // the active turn. Check the live task at consumption, not display attributes.
  redundantTaskNotice(target: string, input: SessionMessageInput): boolean {
    const source = input.source
    if (source.kind !== 'event' || source.coalesced || !source.origin || input.media?.length) return false
    const worker = source.origin.sessionId
    if (source.eventId.startsWith('team-review:') && source.type === 'subagent-review-requested') {
      const member = this.host.state(worker)
      const active = member?.team?.active
      return member?.teamParentSessionId !== target || !active || active.status !== 'in_review'
        || source.eventId !== `team-review:${active.taskId}:${active.revision}:review`
    }
    const task = this.host.state(worker)?.task
    const workflow = task?.workflow
    if (!task || workflow?.mode !== 'parent' || task.creatorSessionId !== target) return false
    const prefix = `task-review:${worker}:`
    if (!source.eventId.startsWith(prefix)) return false
    if (source.type === 'subagent-review-requested') {
      const match = /^(\d+):review$/.exec(source.eventId.slice(prefix.length))
      if (!match) return false
      const revision = Number(match[1])
      return revision < task.revision || (revision === task.revision &&
        (task.status !== 'in_review' || !!workflow.terminal || workflow.decision?.revision === revision))
    }
    const receipt = task.reviewReceipt
    return source.type === 'subagent-complete' && source.eventId === `${prefix}${task.revision}:passed`
      && workflow.terminal === 'passed' && receipt?.actorSessionId === target && receipt.revision === task.revision
      && workflow.submission?.revision === task.revision && workflow.submission.content === input.content
  }

  private async emitReviewOutcome(state: SessionState, kind: 'review' | 'passed' | 'failed', content: string): Promise<void> {
    const task = state.task!
    const w = task.workflow!
    if (kind !== 'review' && w.delivered) return
    // Persist before publishing: restart never replays writes or a successful delivery.
    if (kind !== 'review') await this.saveReviewTask(state, { ...task, workflow: { ...w, delivered: true } })
    await this.host.emit({
      id: `task-review:${state.sessionId}:${task.revision}:${kind}${kind === 'failed' ? `:${task.activeRunId ?? 'none'}` : ''}`, type: kind === 'review' ? 'subagent-review-requested' : kind === 'passed' ? 'subagent-complete' : 'subagent-failed',
      source: 'subagent', targetSessionId: kind === 'review' ? task.creatorSessionId : state.reportTo ?? task.creatorSessionId, senderName: 'Task review', content,
      origin: { sessionId: state.sessionId, inputId: state.executionKey ?? state.sessionId, source: { kind: 'session', sessionId: state.sessionId } },
      meta: { kind: 'subagent', sourceSessionId: state.sessionId, mode: 'task', executionStatus: kind === 'passed' ? 'completed' : kind === 'failed' ? 'failed' : 'pending', revision: task.revision, taskStatus: task.status },
    })
  }

  private async failTaskReview(state: SessionState, reason: string): Promise<void> {
    const task = state.task!
    await this.saveReviewTask(state, { ...task, version: task.version + 1, workflow: { ...task.workflow!, terminal: 'failed', failure: reason } })
    await this.emitReviewOutcome(state, 'failed', `Task review failed: ${reason}`)
  }

  private async advanceTaskReview(state: SessionState): Promise<void> {
    const task = state.task!
    const w = task.workflow!
    const decision = w.decision
    if (w.terminal || !decision) return
    if (decision.outcome === 'blocked') return this.failTaskReview(state, decision.content)
    if (decision.outcome === 'pass') {
      const next = transitionTaskLifecycle(task, w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId!, { type: 'close', revision: decision.revision })
      await this.saveReviewTask(state, { ...task, ...next, version: task.version + 1, reviewReceipt: { actorSessionId: w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId!, revision: task.revision, runId: task.activeRunId!, at: new Date().toISOString() }, workflow: { ...w, terminal: 'passed' } })
      await this.emitReviewOutcome(state, 'passed', w.submission!.content)
      return
    }
    if (task.revision >= w.maxRounds) return this.failTaskReview(state, `Review round budget (${w.maxRounds}) exhausted. ${decision.content}`)
    const next = transitionTaskLifecycle(task, w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId!, { type: 'request_changes', revision: decision.revision })
    await this.saveReviewTask(state, { ...task, ...next, version: task.version + 1, activeRunId: undefined, workflow: { ...w, decision: undefined, reviewerSessionId: undefined } })
    state.executionStatus = 'pending'
    state.completionReported = false
    await this.host.store.saveState(state.sessionId, state)
    this.host.resetAdmission(state.sessionId)
    const input: SessionMessageInput = { id: crypto.randomUUID(), kind: 'message', content: `Review requested changes for revision ${decision.revision}:\n${decision.content}`, policy: 'next-step', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: task.creatorSessionId } }
    this.taskRunInputs.add(input)
    await this.host.deliver(state.sessionId, input)
  }

  private async requestTaskReview(state: SessionState, fact: SessionTurnFact): Promise<void> {
    const task = state.task!
    const w = task.workflow!
    if (w.terminal) return
    if (fact.status !== 'completed') return this.failTaskReview(state, fact.error ?? `Worker ${fact.status}`)
    if (w.submission?.revision === task.revision) return
    const submission = { revision: task.revision, content: fact.content ?? '', artifactRef: task.submissions.at(-1)!.artifactRef }
    await this.saveReviewTask(state, { ...task, workflow: { ...w, submission } })
    const prompt = `Review the fixed submission below against the original assignment and acceptance criteria. Do not edit worker artifacts. Use task(action=review, taskId=${JSON.stringify(state.sessionId)}, revision=${task.revision}, outcome=pass|changes_requested|blocked, content=...) for a structured verdict; natural-language finals are not verdicts.\nOriginal assignment:\n${w.assignment}\nAcceptance criteria:\n${w.criteria}\nIn the verdict content, address each original criterion separately: mark it passed, failed, or not verified, and give the actual evidence or describe the gap. Distinguish independently verified evidence from the worker's claims. Do not return pass if any required criterion failed or was not verified. Do not add acceptance criteria.\nSubmission revision ${task.revision}; artifact: ${submission.artifactRef}\n${submission.content}`
    if (w.mode === 'parent') { await this.emitReviewOutcome(state, 'review', prompt); return }
    const reviewerId = `virtual:review-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const owner = this.host.state(task.creatorSessionId)
    if (!owner) throw new Error('Review creator is unavailable')
    await this.host.buildReviewer(reviewerId, { id: owner.sessionId, physicalId: physicalSessionId(owner) }, { mode: 'task', agentType: w.agentType, parentSessionId: owner.sessionId, description: `Review ${state.name ?? state.sessionId} revision ${task.revision}`, workspaceRoot: state.workspaceRoot, workdir: state.workdir, folderId: state.folderId, workPolicy: state.workPolicy })
    await this.saveReviewTask(state, { ...state.task!, reviewerSessionId: reviewerId, workflow: { ...state.task!.workflow!, reviewerSessionId: reviewerId } })
    await this.host.deliver(reviewerId, { id: crypto.randomUUID(), kind: 'message', content: prompt, policy: 'queue', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: owner.sessionId } })
  }

  reportCompletion(fact: SessionTurnFact): Promise<void> {
    const state = this.host.state(fact.sessionId)
    if (state?.team?.active?.inputId === fact.inputId && !this.host.deleting(fact.sessionId)) {
      return this.track(fact.sessionId, this.host.settleTeam(state, fact))
    }
    if (!state || state.mode !== 'task' || this.host.deleting(fact.sessionId)) return Promise.resolve()
    const reviewOwner = this.reviewOwner(fact.sessionId)
    if (reviewOwner) {
      const w = reviewOwner.task!.workflow!
      if (w.terminal) return Promise.resolve()
      const pending = this.reporting.get(fact.sessionId)
      if (pending) return pending
      const report = Promise.resolve().then(() => {
        // A deletion preflight can still fail. Only a changed binding invalidates this receipt.
        const current = this.reviewOwner(fact.sessionId)
        if (current?.sessionId !== reviewOwner.sessionId || current.task!.workflow!.terminal) return
        return fact.status !== 'completed' || !current.task!.workflow!.decision
          ? this.failTaskReview(current, fact.error ?? 'Reviewer ended without a structured verdict')
          : this.advanceTaskReview(current)
      }).catch(error => this.failTaskReview(reviewOwner, String(error)))
      return this.track(fact.sessionId, report)
    }
    if (state.task && (!fact.runId || fact.runId !== state.task.activeRunId)) return Promise.resolve()
    const targetId = state.reportTo
    if ((!state.task && (!targetId || targetId === fact.sessionId || this.host.deleting(targetId)
      || (targetId === (state.parentSessionId ?? state.parent?.id) && !this.host.state(targetId))))
      || (state.task ? state.task.reportedRunIds.includes(state.task.activeRunId ?? '') : state.completionReported)) return Promise.resolve()
    const key = fact.sessionId
    const pending = this.reporting.get(key)
    if (pending) return pending
    const report = Promise.resolve().then(async () => {
      if (state.task && fact.status === 'completed' && state.task.status === 'working') {
        await this.host.locked(state.sessionId, async () => {
          const task = state.task!
          if (task.status !== 'working') return
          const next = { ...transitionTaskLifecycle(task, state.sessionId, { type: 'submit', runId: task.activeRunId!, artifactRef: `${physicalSessionId(state)}#${fact.turnId}` }), version: task.version + 1, reportedRunIds: task.reportedRunIds }
          await this.persist(state, { task: next, completed: false })
        })
      }
      if (state.task?.workflow) {
        try { await this.requestTaskReview(state, fact) }
        catch (error) { await this.failTaskReview(state, String(error)) }
        return
      }
      const markReported = () => this.host.locked(state.sessionId, async () => {
        const task = state.task
        const next = { ...state, completionReported: true, ...(task && fact.runId ? { task: { ...task, reportedRunIds: [...new Set([...task.reportedRunIds, fact.runId])] } } : {}) }
        await this.host.store.saveState(state.sessionId, next)
        Object.assign(state, next)
      })
      if (!targetId || targetId === fact.sessionId || this.host.deleting(targetId)
        || (targetId === (state.parentSessionId ?? state.parent?.id) && !this.host.state(targetId))) { await markReported(); return }
      const content = (fact.status === 'failed' ? fact.error : fact.content)?.trim()
      const eventId = `subagent-completion:${fact.sessionId}${state.task ? `:${state.task.activeRunId}` : ''}`
      this.completionEvents.set(eventId, { sourceId: fact.sessionId, targetId })
      try {
        await this.host.emit({
          id: eventId,
          type: fact.status === 'failed' ? 'subagent-failed' : fact.status === 'cancelled' ? 'subagent-cancelled' : 'subagent-complete',
          source: 'subagent', targetSessionId: targetId, senderName: 'Subagent',
          content: content || (fact.status === 'cancelled' ? fact.error ?? 'Subagent execution cancelled.' : fact.status === 'failed' ? 'Subagent request failed' : 'Subagent completed.'),
          origin: { sessionId: fact.sessionId, inputId: fact.inputId, source: { kind: 'session', sessionId: fact.sessionId } },
          meta: {
            kind: 'subagent', sourceSessionId: fact.sessionId, agentType: state.agentType,
            mode: state.mode, executionId: state.executionId, executionStatus: fact.status,
            ...(state.task ? { runId: state.task.activeRunId, taskStatus: state.task.status, revision: state.task.revision } : {}),
          },
        })
        await markReported()
      } finally {
        this.completionEvents.delete(eventId)
      }
    })
    return this.track(key, report, true)
  }

  /** Structured acceptance commands. No text message can authorize these transitions. */
  async taskAction(actorSessionId: string, sessionId: string, action: string, expectedVersion?: number, fields: { reviewerSessionId?: string | null; revision?: number; content?: string } = {}): Promise<TaskRecord> {
    let runInput: SessionMessageInput | undefined
    const result = await this.host.locked(sessionId, async () => {
      const actor = this.host.state(actorSessionId)
      const state = this.host.state(sessionId)
      if (!actor || actor.mode === 'call' || !state?.task || this.host.stopped() || this.host.deleting(sessionId)
        || (this.host.projectId && (actor.projectId !== this.host.projectId || state.projectId !== this.host.projectId))) throw new Error('Reviewable task is unavailable')
      const task = state.task
      if (![task.creatorSessionId, task.workerSessionId, task.reviewerSessionId].includes(actorSessionId)) throw new Error('Task access denied')
      if (action === 'read') return structuredClone(task)
      if (task.workflow && action !== 'retry') throw new Error('Managed review tasks use structured review, not manual lifecycle commands')
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion !== task.version) throw new Error('Task version conflict; read the current task before retrying')
      let next: TaskRecord
      if (action === 'retry') {
        if (actorSessionId !== task.creatorSessionId) throw new Error('Only the creator may retry a failed task')
        if (state.mode !== 'task' || state.executionStatus !== 'failed' || task.status !== 'working') throw new Error('Only a failed local worker may be retried')
        if (this.host.active(sessionId) || this.reporting.has(sessionId) || this.host.preparing(sessionId)) throw new Error('Wait for the previous execution and report to settle')
        if (task.workflow && (task.workflow.terminal !== 'failed' || task.workflow.decision)) throw new Error('Review decisions cannot be retried as worker failures')
        next = { ...task, activeRunId: undefined, version: task.version + 1,
          ...(task.workflow ? { workflow: { ...task.workflow, terminal: undefined, failure: undefined, delivered: undefined, submission: undefined, reviewerSessionId: undefined } } : {}) }
        runInput = { id: crypto.randomUUID(), kind: 'message', content: 'Continue the original assignment after the previous execution failed. Inspect the recorded history, tool results, and existing artifacts before acting. Preserve completed work; do not blindly replay tool calls or repeat side effects whose outcome is uncertain. Verify uncertain outcomes first. This is a continuation of the same task, not a new assignment.', policy: 'next-step', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: actorSessionId } }
        this.taskRunInputs.add(runInput)
      } else if (action === 'run') {
        if (actorSessionId !== task.creatorSessionId) throw new Error('Only the creator may run a revision')
        if (!fields.content?.trim()) throw new Error('A revision run requires explicit instructions')
        if (this.host.active(sessionId) || this.reporting.has(sessionId) || !['completed', 'failed', 'cancelled'].includes(state.executionStatus ?? '')) throw new Error('Wait for the previous run and its report to settle')
        if (task.status !== 'changes_requested' && !(task.status === 'working' && ['failed', 'cancelled'].includes(state.executionStatus ?? ''))) throw new Error('Task is not ready for another run')
        next = { ...task, status: 'changes_requested', activeRunId: undefined, version: task.version + 1 }
        runInput = { id: crypto.randomUUID(), kind: 'message', content: fields.content, policy: 'next-step', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: actorSessionId } }
        this.taskRunInputs.add(runInput)
      } else {
        let command: TaskLifecycleAction
        if (action === 'set_reviewer') {
          const reviewer = fields.reviewerSessionId && this.host.state(fields.reviewerSessionId)
          if (fields.reviewerSessionId !== null && (!reviewer || reviewer.mode === 'call' || (this.host.projectId && reviewer.projectId !== this.host.projectId))) throw new Error('Reviewer must be an existing non-call session in this Project')
          command = { type: 'set_reviewer', reviewerSessionId: fields.reviewerSessionId! }
        } else if (action === 'close' || action === 'request_changes') command = { type: action, revision: fields.revision! }
        else if (action === 'cancel') command = { type: 'cancel' }
        else throw new Error('Unknown task action')
        next = { ...transitionTaskLifecycle(task, actorSessionId, command), version: task.version + 1, reportedRunIds: task.reportedRunIds }
        if (action === 'close') next.reviewReceipt = { actorSessionId, revision: task.revision, runId: task.submissions.at(-1)!.runId, at: new Date().toISOString() }
      }
      const patch = { task: next, completed: next.status === 'closed', ...(runInput ? { executionStatus: 'pending' as const, completionReported: false } : {}) }
      await this.persist(state, patch)
      if (runInput) this.host.resetAdmission(sessionId)
      if (action === 'cancel') this.host.cancel(sessionId)
      this.host.changed(sessionId)
      return structuredClone(next)
    })
    if (runInput) {
      try { await this.host.deliver(sessionId, runInput) }
      catch (error) {
        const state = this.host.state(sessionId)
        if (state) { state.executionStatus = 'failed'; await this.host.store.saveState(sessionId, state) }
        throw error
      }
      return structuredClone(this.host.state(sessionId)!.task!)
    }
    return result
  }
}
