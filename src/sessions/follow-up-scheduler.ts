import type { ChatMessage } from '../providers/provider.ts'
import { parseFollowUpOptions } from '../utils/followup-options.ts'
import { errMsg } from '../utils/truncate.ts'
import { recordFollowUpDecision } from './follow-up-diagnostics.ts'
import type { SessionInput, SessionMessageInput, SessionTurnFact } from './input.ts'
import { FOLLOW_UP_MAX_AGE, FOLLOW_UP_MAX_WAKES, followUpInput, followUpPhase, nextFollowUp, staleFollowUpNotice } from './session-follow-up.ts'
import type { SessionState } from './session-store.ts'

/** Read live state on every admission, including inside the state creation lock. */
export interface FollowUpSchedulerHost {
  stopped(): boolean
  states(): Readonly<Record<string, SessionState>>
  getState(id: string): SessionState | undefined
  resolveIdentity(id: string): string
  canFollowUp(state: SessionState): boolean
  /** Preparation in progress or an existing session that isn't quiescent. */
  active(id: string): boolean
  question(id: string): boolean
  asyncWork(id: string, allowRunningProcesses: boolean): boolean
  deleting(id: string): boolean
  historyConflict(id: string): string | undefined
  history(id: string): Promise<readonly ChatMessage[]>
  withStateCreation<T>(id: string, operation: () => Promise<T>): Promise<T>
  saveState(id: string, state: SessionState): Promise<void>
  assertFolderAccess(id: string): void
  assertHistoryWritable(id: string): void
  deliver(id: string, input: SessionInput): Promise<unknown>
  changed(id: string): void
  paused(id: string, reason: string): void
}

export class FollowUpScheduler {
  private started = false
  private hasCronJob?: (id: string) => boolean
  private timer?: ReturnType<typeof setTimeout>
  private draining?: Promise<void>
  private readonly inputs = new WeakSet<SessionInput>()
  private readonly queued = new Map<string, string>()

  constructor(private readonly host: FollowUpSchedulerHost) {}

  /** Start only after explicit recovery; never scan old conversations for missing metadata. */
  start(hasCronJob?: (id: string) => boolean): void {
    this.hasCronJob = hasCronJob
    this.started = true
    this.wake()
  }

  /** Host marks itself stopped first, then awaits settled() during teardown. */
  stop(): void { clearTimeout(this.timer) }
  async settled(): Promise<void> { await this.draining }

  release(id: string): void {
    for (const [inputId, target] of this.queued) {
      if (target === id) this.queued.delete(inputId)
    }
    this.wake()
  }

  hasInput(input: SessionInput): boolean { return this.inputs.has(input) }

  onUserMessage(state: SessionState, isGroup?: boolean): void {
    if (state.followUp === null && this.host.canFollowUp(state) && !isGroup) delete state.followUp
  }

  /** Stage plan and receipt changes in the caller's atomic self-metadata write. */
  stageMetadata(state: SessionState, changes: Partial<SessionState>, plan: SessionState['followUp'], activeRequestId?: string): void {
    if (plan !== undefined) {
      if (!this.host.canFollowUp(state)) throw new Error('Follow-up is available only in ordinary owner Web sessions')
      if (plan && changes.completed === undefined && state.completed) {
        throw new Error('Reopen the session with completed: false before scheduling follow-up')
      }
      changes.followUp = plan
    }
    const wake = state.sessionFollowUp
    // Keep the active turn's disarmed receipt so a replacement after an ask can settle.
    const claimedByActiveTurn = wake?.dueAt === 0 && wake.inputId === activeRequestId
    if (changes.completed === true) {
      changes.followUp = undefined
      changes.sessionFollowUp = undefined
    } else if (plan === null && !claimedByActiveTurn) {
      changes.sessionFollowUp = undefined
    }
  }

  isSettled(state: SessionState): boolean {
    const pendingQuestion = this.host.question(state.sessionId)
    const allowed = state.completed === true || !!state.followUp || pendingQuestion
    recordFollowUpDecision(state, allowed ? 'final_allowed' : 'final_blocked', pendingQuestion)
    return allowed
  }

  /** Read-only export-time snapshot; no question text or request payloads. */
  diagnosis(id: string) {
    const state = this.host.getState(id)
    if (!state) return undefined
    return {
      schedulerStarted: this.started, eligible: this.host.canFollowUp(state),
      pendingInput: this.host.question(id), pendingYield: false,
      pendingQuestion: this.host.question(id),
    }
  }

  private hasAsyncWork(id: string, allowRunningProcesses = false): boolean {
    return !!this.hasCronJob?.(id) || this.host.asyncWork(id, allowRunningProcesses)
  }

  settle(state: SessionState, fact: SessionTurnFact): void {
    if (!this.started || this.host.stopped() || !this.host.canFollowUp(state) || fact.status !== 'completed') return
    const phase = followUpPhase(fact.source)
    const direct = fact.source.kind === 'user' && fact.source.sender.channel === 'web'
      && !fact.source.sender.isGroup && !fact.source.sender.channelAddress
    const prior = state.sessionFollowUp
    // Non-user messages do not start a self-check on their own, but an explicit
    // replacement follow-up written in that turn is a fresh scheduling decision.
    if (!phase && !direct && (!state.followUp || prior)) return
    if (phase && prior?.inputId !== fact.inputId) return
    if (state.completed || state.followUp === null) {
      delete state.sessionFollowUp
      return
    }
    if (this.host.question(state.sessionId)) {
      if (prior) state.sessionFollowUp = { ...prior, dueAt: 0 }
      return
    }
    // Existing async work already has its own continuation path. Do not invent a
    // self-check to compete with it; keep an explicitly saved follow-up dormant.
    if (!state.followUp && this.hasAsyncWork(state.sessionId)) {
      delete state.sessionFollowUp
      return
    }
    state.sessionFollowUp = nextFollowUp(state, phase || state.followUp ? prior : undefined, Date.now(), crypto.randomUUID())
    if (state.sessionFollowUp) recordFollowUpDecision(state, 'scheduled', false)
  }

  /** Only an explicit plan may inspect a still-running process. Do not use the
   * general busy predicate here: it deliberately treats background processes as
   * busy for recovery and automatic work admission. Calls, remote executions,
   * child delivery, cron and questions retain their own continuation authority. */
  private blocked(state: SessionState): boolean {
    const id = state.sessionId
    return this.host.active(id)
      || this.host.question(id) || this.hasAsyncWork(id, state.sessionFollowUp?.phase === 'follow_up')
  }

  private runnable(state: SessionState): boolean {
    const entry = state.sessionFollowUp
    return !!entry?.dueAt && this.host.canFollowUp(state) && !this.hasCronJob?.(state.sessionId) && !state.completed && !state.recovery && !state.retirement
      && !this.host.deleting(state.sessionId) && !this.host.historyConflict(state.sessionId)
      && (entry.phase === 'self_check' ? state.followUp === undefined : !!state.followUp)
  }

  wake(): void {
    if (!this.started || this.host.stopped() || this.draining) return
    clearTimeout(this.timer)
    const now = Date.now()
    let next = Infinity
    for (const state of Object.values(this.host.states())) {
      if (!this.runnable(state) || this.queued.has(state.sessionFollowUp!.inputId)) continue
      const dueAt = state.sessionFollowUp!.dueAt
      next = Math.min(next, Math.max(dueAt, this.blocked(state) ? now + 5_000 : now))
    }
    if (!Number.isFinite(next)) return
    this.timer = setTimeout(() => {
      this.draining = this.drain().catch(error => console.warn(`[session-follow-up] ${errMsg(error)}`)).finally(() => {
        this.draining = undefined
        this.wake()
      })
    }, Math.min(2_147_483_647, next - now))
    this.timer.unref()
  }

  private async drain(): Promise<void> {
    for (const state of Object.values(this.host.states())) {
      if (this.host.stopped()) return
      if (!this.runnable(state) || this.blocked(state)) continue
      const entry = state.sessionFollowUp!
      if (this.queued.has(entry.inputId) || entry.dueAt > Date.now()) continue
      const expired = entry.wakes >= FOLLOW_UP_MAX_WAKES || Date.now() >= entry.startedAt + FOLLOW_UP_MAX_AGE
      if (expired) {
        await this.pause(state.sessionId, entry.inputId, 'the automatic check limit was reached')
        continue
      }
      const lastOptions = entry.phase === 'self_check'
        ? await this.lastAssistantFollowUpOptions(state.sessionId)
        : undefined
      const input = followUpInput(entry, state.followUp, lastOptions)
      this.inputs.add(input)
      this.queued.set(input.id, state.sessionId)
      try {
        await this.host.deliver(state.sessionId, input)
      } catch (error) {
        this.queued.delete(input.id)
        if (!this.host.stopped()) await this.pause(state.sessionId, entry.inputId, errMsg(error))
      }
    }
  }

  private async lastAssistantFollowUpOptions(sessionId: string): Promise<string[] | undefined> {
    try {
      const history = await this.host.history(sessionId)
      for (let i = history.length - 1; i >= 0; i--) {
        const msg = history[i]
        if (msg?.role !== 'assistant') continue
        const text = typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map(part => part.type === 'text' ? part.text : '').join('\n')
            : ''
        return parseFollowUpOptions(text).options
      }
    } catch { /* History lookup is best-effort for self-check hints. */ }
    return undefined
  }

  private async pause(id: string, inputId: string, reason: string): Promise<void> {
    const paused = await this.host.withStateCreation(id, async () => {
      const state = this.host.states()[id]
      if (!state?.sessionFollowUp?.dueAt || state.sessionFollowUp.inputId !== inputId) return false
      const entry = { ...state.sessionFollowUp, dueAt: 0 }
      await this.host.saveState(id, { ...state, sessionFollowUp: entry })
      state.sessionFollowUp = entry
      recordFollowUpDecision(state, 'paused', this.host.question(id))
      this.host.changed(id)
      return true
    })
    if (!paused || this.host.stopped()) return
    this.host.paused(id, reason)
  }

  async claim(id: string, input: SessionInput): Promise<boolean> {
    try {
      if (!this.inputs.has(input)) return false
      return await this.host.withStateCreation(id, async () => {
        const state = this.host.states()[id]
        if (this.host.stopped() || !state || !this.runnable(state) || this.host.question(id)
          || this.hasAsyncWork(id, state.sessionFollowUp?.phase === 'follow_up') || state.sessionFollowUp?.inputId !== input.id) return false
        this.host.assertFolderAccess(id)
        this.host.assertHistoryWritable(id)
        // Claim before any inference. A crash after this boundary never blindly replays the check.
        const entry = { ...state.sessionFollowUp, dueAt: 0, wakes: state.sessionFollowUp.wakes + 1 }
        await this.host.saveState(id, { ...state, sessionFollowUp: entry })
        state.sessionFollowUp = entry
        recordFollowUpDecision(state, 'claimed', false)
        this.host.changed(id)
        return true
      })
    } catch (error) {
      if (!this.host.stopped()) await this.pause(id, input.id, errMsg(error))
      return false
    } finally { this.queued.delete(input.id) }
  }

  /** A real, admitted message wins over an unclaimed wake, even if its timer
   * already queued an input. Claim uses the same lock and rechecks the ID. */
  supersede(id: string, input: SessionMessageInput): Promise<SessionMessageInput | undefined> | undefined {
    const current = this.host.states()[id]
    if (!current?.sessionFollowUp?.dueAt || !this.host.canFollowUp(current)) return undefined
    return this.host.withStateCreation(id, async () => {
      const state = this.host.states()[id]
      if (!state?.sessionFollowUp?.dueAt || !this.host.canFollowUp(state)) return undefined
      const prior = state.followUp
      await this.host.saveState(id, { ...state, followUp: undefined, sessionFollowUp: undefined })
      recordFollowUpDecision(state, 'superseded', this.host.question(id))
      delete state.followUp
      delete state.sessionFollowUp
      this.wake()
      this.host.changed(id)
      return prior ? staleFollowUpNotice(input, prior) : undefined
    })
  }

  /** Purpose-built composer projection: never expose the internal wake receipt. */
  view(id: string): { next: string; after: number; nextRun: string | null } | null {
    const state = this.host.getState(id)
    if (!state || !this.host.canFollowUp(state) || state.completed || !state.followUp) return null
    const entry = state.sessionFollowUp
    const due = entry?.phase === 'follow_up' && entry.dueAt ? new Date(entry.dueAt) : null
    return { ...state.followUp, nextRun: due && Number.isFinite(due.getTime()) ? due.toISOString() : null }
  }

  async cancel(id: string): Promise<void> {
    id = this.host.resolveIdentity(id)
    await this.host.withStateCreation(id, async () => {
      const state = this.host.states()[id]
      if (!state || !this.host.canFollowUp(state) || !state.sessionFollowUp && !state.followUp) return
      await this.host.saveState(id, { ...state, followUp: null, sessionFollowUp: undefined })
      recordFollowUpDecision(state, 'cancelled', this.host.question(id))
      state.followUp = null
      delete state.sessionFollowUp
      this.host.changed(id)
    })
    this.wake()
  }
}
