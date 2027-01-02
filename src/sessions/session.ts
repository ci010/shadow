import { webInputRequestId, type ChatInputDelivery } from '../shared/chat-input-delivery.ts'
import type { Executor } from '../execution/executor.ts'
import type { ToolBridgeFactory } from '../script-runtime/bridge.ts'
import { cleanupTempFiles } from '../utils/paths.ts'
import { physicalSessionId } from './session-identity.ts'
import { assertRealtimeDesktopScope, assertRealtimeInput, hasRealtimeFlags, RealtimeAdmissionError, retryMessage, sessionReplyAddress, type SessionInput, type SessionMessageInput, type SessionTurnFact } from './input.ts'
import { followUpPhase } from './session-follow-up.ts'
import { isContextSizeError, type ChatMessage, type LLMProvider, type LLMProviderOptions, type LLMResponseUsage } from '../providers/provider.ts'
import { estimateTokens } from '../utils/estimate-tokens.ts'
import { Span } from '../otel/tracing.ts'
import { errDetail, errMsg } from '../utils/truncate.ts'
import type { Bus } from '../bus/bus.ts'
import type { CompactResult, HandoffContext, HandoffManager } from './handoff/manager.ts'
import { COMPACT_EVENT_SOURCE, COMPACT_EVENT_TYPE, compactEvent } from './handoff/current-context.ts'
import { runCompactDraft, type CompactReadArgs } from './handoff/draft-runner.ts'
import { scopeCompactRead } from './handoff/read-scope.ts'
import { toolResultText, type ToolDefinition } from '../tools/tool.ts'
import type { LlmRuntimeConfig } from '../agent/llm-config.ts'
import { buildUserChatMessage, ChatImageError } from '../agent/message-builder.ts'
import { prepareNewMessageImages } from '../providers/new-message-images.ts'
import type { SessionStore } from './session-store.ts'
import type { SessionStartEvent, SessionState } from './session-store.ts'
import type { SessionTools } from '../tools/registry.ts'
import { BaseSession, type AutomaticKickoffTurn } from './base-session.ts'
import {
  resolveSessionLocations,
  type WorkdirLookup,
} from './locality.ts'
import { pendingToolCalls, SessionResumeError } from './recovery.ts'
import type { PromptCaptureStore } from './prompt-capture.ts'
import { recoveryTranscript, retainRecoveryImages } from './recovery-images.ts'
import { detachedInference, isImportedContext, type InferencePrefix, type ReflectionHost, type ReflectionPoint, type ReflectionSnapshot } from './reflection-hook.ts'

type LoopEvent =
  | { type: 'message'; msg: SessionInput; llm: LlmRuntimeConfig; immediate?: boolean }
  | { type: 'sleep'; llm: LlmRuntimeConfig }
  | { type: 'compact'; llm: LlmRuntimeConfig }
  | { type: 'realign'; apply: () => Promise<void> }
  | { type: 'archive'; apply: () => Promise<void>; reject: (error: unknown) => void }

interface CompactOptions {
  signal?: AbortSignal
  legacyOnly?: boolean
  recoveryIndex?: string
}

export class Session extends BaseSession {
  private running = false
  private compacting = false
  private failedHotCompactionUsage?: LLMResponseUsage
  private lastInference?: InferencePrefix
  private reflectionInput?: { id: string; message: ChatMessage; first: ChatMessage }
  private reflectionReady?: { point: ReflectionPoint; prefix: InferencePrefix; tail: ChatMessage[] }
  private reflectionTimer?: ReturnType<typeof setTimeout>
  private inbox: LoopEvent[] = []
  /** Host notification once the queue is actually waiting for input. */
  onIdle?: () => void
  private inboxWaiter: ((event: LoopEvent) => void) | null = null
  private stopController = new AbortController()
  private readonly stopped: Promise<void>

  get completion(): Promise<void> { return this.stopped }
  get accepting(): boolean { return !this.stopController.signal.aborted }
  get quiescent(): boolean { return this.inboxWaiter !== null && this.inbox.length === 0 && this.turn === null }

  // ── Active turn state ─────────────────────────────────────────────────
  private turn: SessionTurn | null = null

  /** Debounced sleep timer — fires at lastActivity + inactivityMs. */
  private sleepTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    workspace: string,
    id: string,
    state: SessionState,
    messages: ChatMessage[],
    provider: LLMProvider,
    tools: SessionTools,
    bus: Bus,
    store: SessionStore,
    private readonly handoffManager: HandoffManager,
    private readonly onStopped: (sessionId: string) => void,
    private readonly sleepInactivityMs?: number,
    workdirLookup?: WorkdirLookup,
    remoteExecutor?: Executor,
    evalBridge?: ToolBridgeFactory,
    promptCaptures?: PromptCaptureStore,
    private readonly reflection?: ReflectionHost,
  ) {
    super(
      workspace,
      id,
      state,
      messages,
      provider,
      tools,
      bus,
      store,
      workdirLookup,
      remoteExecutor,
      evalBridge,
      promptCaptures,
    )
    this.stopped = this.run()
    this.stopped.catch((err) =>
      console.error(`[session-manager] Session ${id} crashed:`, errMsg(err))
    )
  }

  private readonly automaticKickoffs = new WeakMap<SessionInput, AutomaticKickoffTurn>()

  attachAutomaticKickoff(input: SessionInput, turn: AutomaticKickoffTurn): void {
    this.automaticKickoffs.set(input, turn)
  }

  /** Work-only wake markers resolve against current durable facts at a safe boundary. */
  workNotificationFinished?: (input: SessionInput) => void
  prepareWorkNotification?: (input: SessionMessageInput) => Promise<SessionMessageInput | null>

  redundantTaskNotice?: (input: SessionMessageInput) => boolean
  prepareSessionFollowUp?: (input: SessionInput) => Promise<boolean>
  settleFollowUpTurn?: (fact: SessionTurnFact) => void
  isFollowUpSettled?: () => boolean
  supersedeFollowUpForWorkNotice?: (input: SessionMessageInput) => Promise<SessionMessageInput | undefined> | undefined

  protected override beforeWorkNotificationPersisted(input: SessionMessageInput): Promise<SessionMessageInput | undefined> | undefined {
    return this.supersedeFollowUpForWorkNotice?.(input)
  }

  protected override followUpFinalAllowed(): boolean { return this.isFollowUpSettled?.() ?? false }

  protected override beforeTurnStateSaved(fact: SessionTurnFact): void {
    // A voice reply (including retry/resume) never starts a General self-check.
    if (!fact.realtime) this.settleFollowUpTurn?.(fact)
  }

  private async prepareQueuedInput(input: SessionInput): Promise<SessionInput | null> {
    if (input.kind === 'message' && input.source.kind === 'event' && input.source.source === 'subagent'
      && this.redundantTaskNotice?.(input)) return null
    if (followUpPhase(input.source) && !await this.prepareSessionFollowUp?.(input)) return null
    if (input.kind === 'message' && input.source.kind === 'event' && input.source.type === 'work-notification-wake') {
      return this.prepareWorkNotification ? this.prepareWorkNotification(input) : null
    }
    return input
  }

  // ── Public API ──────────────────────────────────────────────────────────

  // Runtime-only: pending until included in the context handed to the provider.
  private readonly webInputs = new Map<string, ChatInputDelivery>()
  private readonly savedWebInputs = new Set<string>()

  get webInputDelivery(): ChatInputDelivery[] { return [...this.webInputs.values()] }

  protected override async buildInputMessage(input: SessionMessageInput, cwd: string): Promise<ChatMessage> {
    try {
      return await super.buildInputMessage(input, cwd)
    } catch (error) {
      if (error instanceof ChatImageError) this.trackWebInput(input, 'failed', error.failure)
      throw error
    }
  }

  private trackWebInput(input: SessionInput, status: ChatInputDelivery['status'], imageFailure?: ChatInputDelivery['imageFailure']): void {
    if (!this.id.startsWith('web:') || input.kind !== 'message' || input.source.kind !== 'user'
      || input.source.sender.channel !== 'web') return
    const requestId = input.replyTo?.platformMessageId
    if (!requestId || !/^[a-f0-9-]{36}$/.test(requestId)) return
    const previous = this.webInputs.get(requestId)
    if (previous?.status === status || status === 'failed' && (!previous || this.savedWebInputs.has(requestId))) return
    this.setWebInputDelivery({ requestId, status, content: input.content, timestamp: input.timestamp, media: input.media,
      ...(input.source.realtime ? { realtime: true } : {}),
      ...(imageFailure ? { imageFailure } : {}) })
  }

  private failedImageInput(content: string, media?: string[]) {
    if (!media?.length) return
    return this.webInputDelivery.findLast(entry => entry.imageFailure && entry.content === content
      && entry.media?.length === media.length && media.every((path, i) => path === entry.media![i]))
  }

  private setWebInputDelivery(entry: ChatInputDelivery): void {
    if (entry.status !== 'failed' && !this.webInputs.has(entry.requestId)) {
      const replaced = this.failedImageInput(entry.content, entry.media)
      if (replaced) this.webInputs.delete(replaced.requestId)
    }
    this.webInputs.set(entry.requestId, entry)
    if (entry.status === 'failed') {
      const failures = this.webInputDelivery.filter(entry => entry.status === 'failed')
      if (failures.length > 16) this.webInputs.delete(failures[0]!.requestId)
    }
    this.bus.emit('session.web-input.changed', { sessionId: this.id })
  }

  protected override onRealtimeDesktopStarted(requestId: string): void {
    this.savedWebInputs.delete(requestId)
    if (this.webInputs.delete(requestId)) this.bus.emit('session.web-input.changed', { sessionId: this.id })
    this.lastInference = undefined
    this.reflectionInput = undefined
  }

  protected override onUserMessageWrite(message: ChatMessage, saved: boolean, ownerInputId?: string): void {
    if (this.reflection && saved) {
      if (isImportedContext(message)) this.reflection.imported = true
      if (ownerInputId) this.reflectionInput = { id: ownerInputId, message, first: this.reflectionInput?.first ?? message }
    }
    const requestId = webInputRequestId(message.content)
    const entry = requestId && this.webInputs.get(requestId)
    if (!entry) return
    if (saved) this.savedWebInputs.add(entry.requestId)
    else this.setWebInputDelivery({ ...entry, status: 'failed' })
  }

  protected override onInferenceDispatched(
    messages: ChatMessage[], tools: ToolDefinition[], options: Omit<LLMProviderOptions, 'signal'>,
    history: readonly ChatMessage[], legacyQQ: boolean, nativeMedia: boolean, foregroundOnly: boolean,
  ): void {
    // Compact must rebuild from durable summaries after an audit. Drop this
    // reflection candidate even if more tools run before the turn completes.
    if (foregroundOnly) {
      this.lastInference = undefined
      this.reflectionInput = undefined
    } else {
      this.lastInference = { physicalId: this.physicalSessionId, messages, tools, options, history, legacyQQ, nativeMedia }
    }
    if (!this.webInputs.size) return
    let changed = false
    for (const message of messages) {
      if (message.role !== 'user') continue
      const requestId = webInputRequestId(message.content)
      if (!requestId) continue
      this.savedWebInputs.delete(requestId)
      if (this.webInputs.delete(requestId)) changed = true
    }
    if (changed) this.bus.emit('session.web-input.changed', { sessionId: this.id })
  }

  protected override async finishTurn(fact: SessionTurnFact): Promise<void> {
    try {
      await super.finishTurn(fact)
      if (fact.status === 'completed') this.captureReflection()
    } finally {
      this.reflectionInput = undefined
    }
  }

  // Only a newly persisted direct input actually present in a dispatched
  // request can advance this cursor. Freeze the tail here, not after a later
  // event, follow-up or callback has had a chance to replace lastInference.
  private captureReflection(): void {
    const host = this.reflection, input = this.reflectionInput, prefix = this.lastInference
    if (!host || host.imported || !input || !prefix || this.messagePersistenceFailed || this.tools.boundary
      || prefix.physicalId !== this.physicalSessionId || !prefix.history.includes(input.message)
      || !prefix.history.every((message, index) => this.messages[index] === message)
      || pendingToolCalls(this.messages).length) return
    this.reflectionInput = undefined
    const prior = this.reflectionReady?.point
    const earlier = prior?.model === prefix.options.model ? prior.start : undefined
    this.reflectionReady = undefined
    try {
      host.assertCurrent(prefix.options.model)
      // Only the activation system prompt is synthetic; a handoff summary
      // counts as the first physical message in the new segment.
      const offset = host.omitted - 1
      const point: ReflectionPoint = {
        sessionId: this.id, physicalId: prefix.physicalId, segmentIndex: this.state.segmentIndex,
        start: earlier ?? offset + this.messages.indexOf(input.first), end: offset + this.messages.length,
        focus: this.state.focus, inputId: input.id, model: prefix.options.model,
      }
      // Native readers/callbacks cannot safely escape the foreground turn.
      if (!prefix.nativeMedia) this.reflectionReady = { point, prefix, tail: this.messages.slice(prefix.history.length) }
      host.pending?.({ ...point })
    } catch { /* Best effort; no foreground failure or bus event. */ }
  }

  private reflect(trigger: ReflectionSnapshot['trigger']): void {
    const host = this.reflection, ready = this.reflectionReady
    if (!host || !ready) return
    this.reflectionReady = undefined
    clearTimeout(this.reflectionTimer)
    const { point, prefix, tail } = ready
    if (!this.accepting || this.state.recovery || this.tools.boundary || point.physicalId !== this.physicalSessionId
      || !prefix.history.every((message, index) => this.messages[index] === message)
      || !tail.every((message, index) => this.messages[prefix.history.length + index] === message)) return
    try {
      host.assertCurrent(prefix.options.model)
      this.tools.assertSnapshot?.()
      const foreground = host.begin()
      const suffix = this.projectModelHistory(foreground, prefix.legacyQQ, undefined, tail)
      // The scheduler may decline the snapshot without ever calling infer.
      void suffix.catch(() => {})
      host.reflection({ ...point, focus: this.state.focus, trigger, infer: detachedInference(host, prefix, suffix, foreground) })
    } catch { /* A rejected snapshot must not block sleep, input or handoff. */ }
  }

  private steerInput(turn: SessionTurn, input: SessionMessageInput, llm: LlmRuntimeConfig): void {
    turn.steerQueue.push({ type: 'message', msg: input, llm })
    this.trackWebInput(input, 'steer')
  }

  /** Current turn phase: idle (no turn), llm (waiting on LLM), or tool (executing tools). */
  get phase(): 'idle' | 'llm' | 'tool' {
    if (!this.turn) return 'idle'
    return this.turn.executingTools ? 'tool' : 'llm'
  }

  /** Channel correlation or event input ID, never inferred from a session ID. */
  get activeRequestId(): string | undefined {
    return this.turn?.message.replyTo?.platformMessageId ?? this.turn?.message.id
  }

  acceptsRealtimeGuide(requestId: string, target: string, model?: string): boolean {
    const turn = this.turn
    const source = turn?.message.source
    return this.accepting && !!turn && !turn.abortController.signal.aborted && this.activeRequestId === requestId
      && source?.kind === 'user' && source.realtimeDesktop === true && source.realtimeTarget === target
      && source.realtimeModel === model
  }

  /** Push a message into this session's inbox or handle it mid-turn. */
  dispatch(msg: SessionInput, llm: LlmRuntimeConfig): void {
    if (!this.accepting) throw new Error(`Session ${this.id} is stopped`)
    if (this.state.realtimeHub && (msg.source.kind !== 'user' || !msg.source.realtime)) throw new RealtimeAdmissionError(403)
    // The waiter is cleared synchronously on dispatch, before a turn is visible.
    // Never let a realtime message enter steering, abort or buffered delivery.
    if (msg.source.kind === 'user' && hasRealtimeFlags(msg.source)) {
      assertRealtimeInput(this.id, msg)
      if (msg.source.realtimeTarget) {
        assertRealtimeDesktopScope(this.state, this.id, this.state.projectId, msg.source.realtimeTarget, this.workspace, this.workdirLookup)
      }
      if (!this.quiescent || this.compacting || this.state.recovery) throw new RealtimeAdmissionError(409)
      if (this.state.realtimeHub) {
        if (msg.source.realtimeModel !== llm.model) throw new RealtimeAdmissionError(409)
        this.hubProposal = undefined
        this.hubFailure = undefined
      }
    }
    if (msg.kind === 'control' && msg.command.type === 'resume' && !this.quiescent) {
      throw new SessionResumeError('The conversation has active or queued work. Wait before continuing.')
    }
    // Older clients send retry:true even when an upload failed before history
    // admission. Rebuild only that exact unsaved input, never a persisted turn.
    if (msg.kind === 'control' && msg.command.type === 'retry' && msg.source.kind === 'user'
      && msg.source.sender.channel === 'web' && this.failedImageInput(msg.command.fallbackContent ?? '', msg.command.media)) {
      msg = retryMessage(msg)
    }
    // Cancel sleep timer — we have work.
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer)
      this.sleepTimer = null
    }

    // A compact can run inside an active turn. Do not let newly admitted
    // messages steer it or let a retry interrupt its inference.
    if (this.compacting && (msg.kind === 'message' || msg.command.type === 'retry')) {
      this.pushEvent({ type: 'message', msg, llm })
      return
    }

    if (msg.kind === 'control') {
      if (this.rateLimitWait && msg.command.type !== 'cancel' && msg.command.type !== 'compact') {
        throw new SessionResumeError('The model is automatically waiting for a rate limit. Cancel the current request before continuing.')
      }
      if (msg.command.type === 'cancel') {
        this.cancel()
        this.scheduleSleepCheck(llm)
      }
      else if (msg.command.type === 'compact') this.requestCompact(llm)
      else {
        // Retry replays history, never a steerable prompt. Interrupt an active
        // provider request, but let running tools finish/persist their results.
        if (this.turn && !this.turn.executingTools) this.turn.abort()
        this.pushEvent({ type: 'message', msg, llm })
      }
      return
    }

    // Silent / non-urgent events never interrupt an active turn: enqueue them
    // so they are handled (or, for silent, merely recorded) after this turn.
    if (
      msg.policy === 'silent' || msg.policy === 'queue'
    ) {
      this.pushEvent({ type: 'message', msg, llm })
      return
    }

    // A published QQ answer is no longer steerable. Keep even interactive
    // follow-ups FIFO behind its receipt, without aborting the dispatch wait.
    if (!this.turn || this.settlingQQAnswer) {
      this.pushEvent({ type: 'message', msg, llm })
      return
    }

    if (msg.policy === 'next-step') {
      this.steerInput(this.turn, msg, llm)
      return
    }

    if (!this.turn.executingTools) {
      this.turn.abort()
      console.log(
        `[session-loop] Aborting ${this.id} turn for new message during llm request phase`,
      )
      // An interrupting Web prompt owns the next turn, not the oldest queued prompt.
      if (msg.policy === 'interactive' && msg.source.kind === 'user' && msg.source.sender.channel === 'web') {
        this.inbox.splice(this.afterImmediate(), 0, { type: 'message', msg, llm, immediate: true })
        this.trackWebInput(msg, 'sending')
      } else this.pushEvent({ type: 'message', msg, llm })
      return
    }

    // Interactive guidance joins the next inference regardless of tool duration.
    this.steerInput(this.turn, msg, llm)
  }

  /** Archive channel context at a mailbox boundary, never as a turn. In particular,
   * do not reconcile recovery, close tool calls, compact, or run boundary tools. */
  archiveChannelInput(input: SessionMessageInput): Promise<void> {
    if (!this.accepting) return Promise.reject(new Error('Session is stopping.'))
    return new Promise<void>((resolve, reject) => {
      this.pushEvent({ type: 'archive', reject, apply: async () => {
        try {
          const physicalId = this.physicalSessionId
          // The marker and message are one stored record. Replays after restart
          // deduplicate within this context epoch, not across unrelated threads.
          for await (const record of this.store.readSessionLog(physicalId)) {
            if (record.channel_input_id === input.id) { resolve(); return }
          }
          const locations = resolveSessionLocations(this.workspace, this.state, undefined, this.workdirLookup)
          if (!locations.workdir.available) throw new Error(`Session workdir unavailable: ${locations.workdir.reason}`)
          const cwd = locations.workdir.locality === 'local' ? locations.workdir.path : locations.sessionDataDir
          const [prepared] = await prepareNewMessageImages([await buildUserChatMessage(input, this.workspace, cwd)], this.stopController.signal)
          const message = { ...prepared, timestamp: input.timestamp }
          await this.store.appendMessages(physicalId, [{
            role: message.role, content: message.content, name: message.name,
            timestamp: message.timestamp, channel_input_id: input.id,
          }])
          this.messages.push(message)
          this.bus.emit('session.message.appended', { sessionId: this.id, physicalSessionId: physicalId, message })
          resolve()
        } catch (error) { reject(error) }
      } })
    })
  }

  /** Trigger compaction manually (routed through the event loop to avoid races). */
  requestCompact(llm: LlmRuntimeConfig): void {
    this.pushEvent({ type: 'compact', llm })
  }

  /** Runs between turns, preserving already admitted inputs and in-flight tool results. */
  requestRealignment(apply: () => Promise<void>): void {
    if (!this.accepting) throw new Error('Session is stopping.')
    const event: LoopEvent = { type: 'realign', apply }
    if (this.inboxWaiter) this.pushEvent(event)
    else this.inbox.unshift(event)
  }

  async replaceConversationContext(prompt: string): Promise<void> {
    if (this.turn) throw new Error('Conversation context replacement requires a tool-safe boundary.')
    const previous = physicalSessionId(this.state)
    const timestamp = new Date().toISOString()
    const next = { ...this.state, segmentIndex: this.state.segmentIndex + 1, contextResetAt: timestamp,
      lastKnownTokens: 0, lastActivityAt: timestamp, recovery: undefined, preloadTools: undefined }
    const target = physicalSessionId(next)
    const system = this.messages.find(message => message.role === 'system')?.content
    if (typeof system !== 'string') throw new Error('Cannot retain the activation system prompt.')
    await this.store.createSessionLog(target, [{
      sessionId: this.id, physicalIdVersion: next.physicalIdVersion, previous_physical_id: previous,
      timestamp, context_reset: true, summary_context: prompt,
    }])
    try { await this.store.saveState(this.id, next) }
    catch (error) {
      try { await this.store.deleteSessionLog(target) }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'Conversation context publication and cleanup failed.') }
      throw error
    }
    Object.assign(this.state, next)
    this.messages = [{ role: 'system', content: system }, { role: 'user', name: '__context_handoff__', content: prompt }]
    this.lastInference = undefined
    this.reflectionInput = this.reflectionReady = undefined
    if (this.reflection) {
      this.reflection.omitted = 0
      this.reflection.imported = false
    }
    this.usage = undefined
    this.clearReadCache()
    await this.tools.resetDynamicAndWait()
    this.bus.emit('session.handoff', { sessionId: this.id, sourceSessionId: previous, targetSessionId: target })
  }

  /** Promote the original admission, never replay its text or rebuild its model snapshot.
   * A steer already draining into history is no longer movable, even if still visible. */
  sendWebInputNow(requestId: string): boolean {
    const status = this.webInputs.get(requestId)?.status
    if (!this.accepting || (status !== 'queue' && status !== 'steer')) return false
    const source = status === 'queue' ? this.inbox : this.turn?.steerQueue
    if (!source) return false
    const index = source.findIndex(event => event.type === 'message' && event.msg.kind === 'message'
      && event.msg.source.kind === 'user' && event.msg.source.sender.channel === 'web'
      && event.msg.replyTo?.platformMessageId === requestId)
    if (index < 0) return false
    const event = source[index]!
    if (event.type !== 'message') return false
    source.splice(index, 1)
    this.inbox.splice(this.afterImmediate(), 0, { ...event, immediate: true })
    this.trackWebInput(event.msg, 'sending')
    this.cancel()
    return true
  }

  private afterImmediate(): number {
    const index = this.inbox.findIndex(event => event.type !== 'message' || !event.immediate)
    return index < 0 ? this.inbox.length : index
  }

  /** Cancel only this delegation, never an unrelated user turn in the same conversation. */
  async cancelDelegation(inputId: string): Promise<void> {
    const queued = this.inbox.findIndex(event => event.type === 'message' && event.msg.id === inputId)
    if (queued >= 0) { this.inbox.splice(queued, 1); return }
    const turn = this.turn
    if (!turn || turn.message.id !== inputId) throw new Error('Delegation is settling; inspect its result before cancelling')
    turn.abort()
    await turn.settled.promise
  }

  /** Cancel only the active turn; already queued inputs remain admitted. */
  cancel(): void {
    this.turn?.abort()
  }

  /**
   * Start the per-session event loop.
   * Returns a promise that resolves when the loop stops (sleep timeout or
   * explicit {@link stop}).
   */
  private async run(): Promise<void> {
    this.running = true
    console.debug(`[session-loop] Started: ${this.id}`)

    while (this.running) {
      let event: LoopEvent
      try {
        event = await this.consumeEvent()
        if (!this.accepting) {
          if (event.type === 'archive') event.reject(new Error('Session stopped before history admission.'))
          break
        }
      } catch {
        // consumeEvent rejects when stopController aborts — exit the loop.
        break
      }

      try {
        if (event.type === 'archive') {
          await event.apply()
        } else if (event.type === 'realign') {
          await event.apply()
        } else if (event.type === 'sleep') {
          await this.sleep(event.llm)
          // If messages arrived during compaction, keep running to process them.
          if (this.inbox.length > 0) continue
          this.stop()
          break
        } else if (event.type === 'compact') {
          // A turn can enter recovery after the control was queued. Never
          // replace the transcript needed to resume interrupted tool calls.
          if (!this.state.recovery) await this.compact(event.llm)
        } else {
          const kickoff = this.automaticKickoffs.get(event.msg)
          const prepared = await this.prepareQueuedInput(event.msg)
          if (!prepared) { this.scheduleSleepCheck(event.llm); continue }
          event.msg = prepared
          this.trackWebInput(event.msg, 'sending')
          this.turn = new SessionTurn(event.msg)
          this.activityChanged()
          await this.processInput(
            this.turn.message,
            event.llm,
            this.turn.abortController.signal,
            kickoff,
          ).catch(error => {
            // A failed strict append may actually have reached disk. Drop the
            // live instance so reconciliation/recovery uses the physical log.
            if (kickoff) this.stop()
            throw error
          }).finally(() => {
            kickoff?.finished()
            this.workNotificationFinished?.(event.msg)
            const turn = this.turn
            this.trackWebInput(event.msg, 'failed')
            // Steering admitted while a provider/tool was aborting still needs
            // its own turn if it was never consumed by the active one.
            if (this.accepting && turn) {
              for (const { msg } of turn.steerQueue) this.trackWebInput(msg, 'queue')
              if (turn.steerQueue.length) this.inbox.splice(this.afterImmediate(), 0, ...turn.steerQueue)
            }
            turn?.settled.resolve()
            this.turn = null
            this.activityChanged()
          })
        }
      } catch (err) {
        if (this.state.realtimeHub && event.type === 'message') this.failHub(event.msg.id)
        else console.error(errDetail(err), `[session-loop] Error in ${this.id}`)
        if (event.type === 'realign') {
          const reply = sessionReplyAddress(this.id)
          this.bus.emit('message.outbound', {
            event: 'response', channel: reply?.channel ?? 'system', chatId: reply?.chatId ?? this.id,
            channelAddress: reply?.channelAddress, done: true,
            content: `Work transition remains pending: ${errMsg(err)}. Inspect work state and retry; no successful replacement is implied.`,
          })
        }
      }

      // After processing, if no queued messages remain start the sleep timer.
      if (this.inbox.length === 0 && event.type !== 'realign' && event.type !== 'archive') {
        this.scheduleSleepCheck(event.llm)
      }
    }

    console.debug(`[session-loop] Stopped: ${this.id}`)
    this.clearReadCache()
    this.tools.resetDynamic()
    this.onStopped(this.id)
  }

  /** Signal the loop to stop. */
  stop(): void {
    this.running = false
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer)
      this.sleepTimer = null
    }
    clearTimeout(this.reflectionTimer)
    this.stopController.abort()
    this.turn?.abort()
    for (const event of this.inbox) {
      if (event.type === 'archive') event.reject(new Error('Session stopped before history admission.'))
    }
    this.inbox = []
  }

  // ── BaseSession overrides ─────────────────────────────────────────────

  protected override async appendMessages(
    llm: LlmRuntimeConfig,
    ...messages: ChatMessage[]
  ): Promise<void> {
    if (messages.length === 0) return

    // Check if we need compaction
    const usage = this.usage
    if (usage) {
      const totalTokens = usage.totalTokens
      this.state.lastKnownTokens = totalTokens
      await this.saveState()

      const extra = estimateTokens(messages)

      // Never compact in the middle of a tool call / result cycle.
      const hasToolResults = messages.some((m) => m.role === 'tool')
      const hasPendingToolCalls = messages.some((m) =>
        m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0
      )

      if (
        !hasToolResults && !hasPendingToolCalls && usage !== this.failedHotCompactionUsage &&
        this.handoffManager.shouldHandoff(usage, true, extra, llm.contextWindow)
      ) {
        try { await this.compact(llm) }
        catch (error) {
          // Do not fail every queued input by retrying a failed summary against
          // the same usage sample before a normal inference can run again.
          this.failedHotCompactionUsage = usage
          throw error
        }
      }
    }

    await super.appendMessages(llm, ...messages)
    this.scheduleSleepCheck(llm)
  }

  protected async saveState(): Promise<void> {
    await this.store.saveState(this.id, this.state)
  }

  protected override hasPendingContext(): boolean { return !!this.turn?.steerQueue.some(({ msg }) => msg.source.kind === 'session') }

  protected override async drainPendingMessages(
    llm: LlmRuntimeConfig,
  ): Promise<void> {
    if (!this.turn) return
    const locations = resolveSessionLocations(
      this.workspace,
      this.state,
      undefined,
      this.workdirLookup,
    )
    if (!locations.workdir.available) {
      throw new Error(
        `Session workdir unavailable: ${locations.workdir.reason}`,
      )
    }
    const cwd = locations.workdir.locality === 'local'
      ? locations.workdir.path
      : locations.sessionDataDir
    while (this.turn.steerQueue.length > 0) {
      // Consumed guidance joins the active turn and does not switch its model.
      const queued = this.turn.steerQueue.map(({ msg }) => msg)
      this.turn.steerQueue = []
      const steerQueue: SessionMessageInput[] = []
      try {
        for (const input of queued) {
          const prepared = await this.prepareQueuedInput(input)
          if (prepared?.kind === 'message') steerQueue.push(prepared)
        }
        await this.appendMessages(llm, ...await Promise.all(steerQueue.map(input => this.buildInputMessage(input, cwd))))
        for (const input of steerQueue) this.notifyInputPersisted(input)
      } finally {
        for (const input of steerQueue) this.workNotificationFinished?.(input)
        for (const input of queued) this.trackWebInput(input, 'failed')
      }
      if (this.responseContext && steerQueue.some(input => input.source.kind === 'user')) {
        this.responseContext = { ...this.responseContext, userInvolved: true }
      }
    }
  }

  protected override onToolPhaseStart(): void {
    if (this.turn) this.turn.executingTools = true
    this.activityChanged()
  }

  protected override onToolPhaseEnd(): void {
    if (this.turn) this.turn.executingTools = false
    this.activityChanged()
  }

  protected override async handleTokenLimitExceeded(
    llm: LlmRuntimeConfig,
  ): Promise<boolean> {
    console.warn(`[${this.id}] Token limit exceeded, compacting session`)
    await this.compact(llm, { legacyOnly: true })
    return true
  }

  protected override async handleRequestedContextHandoff(
    llm: LlmRuntimeConfig,
    signal: AbortSignal,
    reason?: string,
  ): Promise<boolean> {
    console.info(`[${this.id}] Model requested context handoff${reason ? ` (${reason})` : ''}`)
    await this.compact(llm, { signal })
    return true
  }

  protected override async handleImageRequestTimeout(llm: LlmRuntimeConfig, signal: AbortSignal): Promise<boolean> {
    // Do not turn a hard-bounded evaluation/automation into extra model work.
    if (this.tools.inferenceRequestLimit !== undefined) return false
    return this.whileCompacting(() => this.compactAfterImageTimeout(llm, signal))
  }

  private async compactAfterImageTimeout(llm: LlmRuntimeConfig, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    const { index, ...stats } = await retainRecoveryImages(this.workspace, this.id, this.messages, signal)
    await this.store.appendRawEvents(this.physicalSessionId, [{ provider_recovery_images: {
      at: new Date().toISOString(), ...stats, indexed: !!index,
    } }])
    const recoveryIndex = index && `${stats.saved} image snapshot(s) retained after timeout. Read ${index} for sources and individual image references.`
    await this.compactSegment(llm, { signal, legacyOnly: true, recoveryIndex })
    return true
  }

  // ── Inbox helpers ──────────────────────────────────────────────────────

  private pushEvent(event: LoopEvent): void {
    if (!this.accepting) return
    if (event.type === 'message') this.trackWebInput(event.msg, this.inboxWaiter ? 'sending' : 'queue')
    if (this.inboxWaiter) {
      const waiter = this.inboxWaiter
      this.inboxWaiter = null
      waiter(event)
    } else {
      this.inbox.push(event)
    }
  }

  private consumeEvent(): Promise<LoopEvent> {
    if (!this.accepting) return Promise.reject(new Error('Session stopped'))
    const buffered = this.inbox.shift()
    if (buffered) return Promise.resolve(buffered)

    return new Promise<LoopEvent>((resolve, reject) => {
      const abort = () => {
        this.inboxWaiter = null
        reject(new Error('Session stopped'))
      }
      if (this.reflection && this.reflectionReady && !this.state.recovery) {
        this.reflectionTimer = setTimeout(() => {
          if (this.quiescent) this.reflect('idle')
        }, this.reflection.idleMs)
        this.reflectionTimer.unref()
      }
      this.inboxWaiter = (event) => {
        clearTimeout(this.reflectionTimer)
        this.stopController.signal.removeEventListener('abort', abort)
        resolve(event)
      }
      this.stopController.signal.addEventListener('abort', abort, { once: true })
      this.onIdle?.()
    })
  }

  // ── Sleep ───────────────────────────────────────────────────────────────

  @Span('session.sleep')
  private async sleep(llm: LlmRuntimeConfig): Promise<void> {
    try {
      if (this.state.recovery) return
      this.reflect('sleep')
      const messages = this.messages
      console.info(
        `[sleep] Putting session to sleep: ${this.id} (${messages.length} messages)`,
      )

      // Compact if token usage exceeds handoff threshold
      const tokens = this.state.lastKnownTokens ?? 0
      const usage = {
        promptTokens: tokens,
        completionTokens: 0,
        totalTokens: tokens,
      }
      if (this.handoffManager.shouldHandoff(usage, false, 0, llm.contextWindow)) {
        await this.compact(llm)
        console.info(`[sleep] Session compacted (cold): ${this.id}`)
      }

      // Session memory (summary) is intentionally retained across sleep so the
      // session can resume with its context (MEM.md: under-threshold sleep only
      // flushes, keeps state). Modified Files / conventions live in separate
      // files and always persist.

      this.tools.resetDynamic()
      this.clearReadCache()
      this.bus.emit('session.slept', { sessionId: this.id })
      await cleanupTempFiles(this.workspace, 15 * 60_000)
    } catch (err) {
      console.error(
        `[session-loop] sleepSession failed for ${this.id}:`,
        errMsg(err),
      )
    }
  }

  private async readCompactContext(args: CompactReadArgs, messageId: string, signal: AbortSignal): Promise<string> {
    const read = this.tools.get('read')
    if (!read) throw new Error('This session does not allow evidence reads; only the handoff draft is readable.')
    const boundary = this.tools.boundary
    const target = scopeCompactRead(args, this.state, !!boundary || !!this.state.channelBoundary || !!this.state.serviceGeneration)
    if ('index' in target) return target.index
    const request = target.args
    if (read.readonly === false || (typeof read.readonly === 'function' && !read.readonly({ ...request }))) {
      throw new Error('Compact cannot perform this read because it has side effects.')
    }
    const { workdir } = resolveSessionLocations(this.workspace, this.state, undefined, this.workdirLookup)
    if (!target.virtual && !workdir.available) throw new Error('Session workdir is unavailable; no filesystem fallback is allowed.')
    if (!target.virtual && workdir.available && workdir.locality === 'remote' && !this.remoteExecutor) {
      throw new Error('Remote read is unavailable; no Main filesystem fallback is allowed.')
    }
    const reply = sessionReplyAddress(this.id)
    const result = await this.tools.execute('read', { ...request }, {
      tools: this.tools, projectId: this.state.projectId, memoryAccess: boundary?.memoryAccess,
      sessionId: this.id, physicalSessionId: this.physicalSessionId, messageId, signal,
      channel: reply?.channel ?? 'system', chatId: reply?.chatId ?? this.id, channelAddress: reply?.channelAddress,
      senderId: 'session.compact', inputSource: 'event', folderId: this.state.folderId,
      ...(workdir.available && workdir.locality === 'local' ? { cwd: workdir.path } : {}),
      ...(workdir.available && workdir.locality === 'layerfs' ? { layerfsWorkdir: { workspace: workdir.workspace } } : {}),
      ...(workdir.available && workdir.locality === 'remote' && this.remoteExecutor ? {
        remoteWorkdir: { nodeId: workdir.workdir.nodeId, workdirId: workdir.workdir.workdirId, executor: this.remoteExecutor },
      } : {}),
    })
    return toolResultText(result)
  }

  /** Run bounded maintenance in the active segment, outside normal turn dispatch. */
  private async summarizeCurrentContext(llm: LlmRuntimeConfig, signal: AbortSignal): Promise<HandoffContext | undefined> {
    const id = crypto.randomUUID()
    const timestamp = new Date().toISOString()
    const prefix = this.lastInference?.physicalId === this.physicalSessionId ? this.lastInference : undefined
    const tools = prefix?.tools ?? this.tools.getDefinitions()
    const carriers = ['read', 'write', 'invoke_tool']
    if (!carriers.every(name => this.tools.has(name) && tools.some(def => def.function.name === name))) {
      return undefined // Do not change the provider's tool prefix to add a missing carrier.
    }
    if (prefix && !prefix.history.every((message, index) => this.messages[index] === message)) {
      return undefined // History was replaced; do not resurrect superseded input.
    }
    const { model, temperature, maxTokens, thinking, reasoningEffort } = llm
    const options = prefix?.options ?? { model, temperature, maxTokens, thinking, reasoningEffort }
    const suffix = await this.projectModelHistory(signal, prefix?.legacyQQ ?? this.id.startsWith('qq:'), undefined,
      this.messages.slice(prefix?.history.length ?? 0))
    const messages = [...prefix?.messages ?? [], ...suffix, compactEvent(id, timestamp)]
    signal.throwIfAborted()
    // Keep an audit record, not a replayable user input or an unfinished tool call.
    await this.store.appendRawEvents(this.physicalSessionId, [{
      type: COMPACT_EVENT_TYPE, source: COMPACT_EVENT_SOURCE, id, timestamp,
    }])
    const deadline = AbortSignal.timeout(120_000)
    const maintenanceSignal = AbortSignal.any([signal, deadline])
    const assertCurrent = () => {
      this.tools.assertSnapshot?.()
      this.tools.boundary?.assertCurrent()
    }
    try {
      const receipt = await runCompactDraft({
        messages, signal: maintenanceSignal, assertCurrent,
        read: args => this.readCompactContext(args, id, maintenanceSignal),
        infer: async context => {
          await this.tools.boundary?.beforeInference(maintenanceSignal)
          maintenanceSignal.throwIfAborted()
          assertCurrent()
          return this.provider.chat(context, tools, { ...options, signal: maintenanceSignal })
        },
      })
      if (!receipt) console.warn('[compact-v2] No submitted draft, using legacy synthesis')
      return receipt
    } catch (error) {
      signal.throwIfAborted()
      assertCurrent()
      if (!deadline.aborted && !isContextSizeError(error)) throw error
      console.warn(deadline.aborted ? '[compact-v2] Maintenance timed out, using legacy synthesis'
        : '[compact-v2] Current context exceeds request size, using legacy synthesis')
      return undefined
    }
  }

  private async whileCompacting<T>(run: () => Promise<T>): Promise<T> {
    this.compacting = true
    try { return await run() }
    finally { this.compacting = false }
  }

  private compact(llm: LlmRuntimeConfig, options: CompactOptions = {}): Promise<CompactResult> {
    return this.whileCompacting(() => this.compactSegment(llm, options))
  }

  /** Synthesize continuity, then commit the same segment format for either strategy. */
  private async compactSegment(llm: LlmRuntimeConfig, options: CompactOptions): Promise<CompactResult> {
    const { legacyOnly, recoveryIndex } = options
    const boundary = this.tools.boundary
    const useCurrentContext = !legacyOnly && this.handoffManager.compactV2 && !pendingToolCalls(this.messages).length
    const signals = [options.signal ?? this.stopController.signal]
    if (useCurrentContext && this.turn) signals.push(this.turn.abortController.signal)
    if (boundary) signals.push(boundary.signal)
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals)
    signal.throwIfAborted()
    await boundary?.beforeInference(signal)
    this.captureReflection()
    this.reflect('compact')
    const sessionId = this.id
    const state = this.state
    await this.recordContextEvent('work', this.tools.getWorkGuard()?.prompt(this.id) ?? '')
    const messages = this.messages

    const sourcePhysicalId = physicalSessionId(state)
    const targetPhysicalId = physicalSessionId(state, state.segmentIndex + 1)
    const receipt = useCurrentContext ? await this.summarizeCurrentContext(llm, signal) : undefined
    const handoff = receipt ? await this.handoffManager.createFromContext(
      sessionId, sourcePhysicalId, targetPhysicalId, messages.length, receipt, signal, boundary, this.state,
    ) : await this.handoffManager.create(
      sessionId,
      sourcePhysicalId,
      targetPhysicalId,
      recoveryIndex ? recoveryTranscript(messages) : messages,
      llm.model,
      this.tools.boundary,
      this.state,
      llm.contextWindow,
      signal,
    )
    signal.throwIfAborted()
    this.tools.boundary?.assertCurrent()
    if (recoveryIndex) handoff.prompt += `\n\n${recoveryIndex}`

    const startEvent: SessionStartEvent = {
      sessionId,
      physicalIdVersion: state.physicalIdVersion,
      previous_physical_id: sourcePhysicalId,
      timestamp: handoff.timestamp,
      summary_context: handoff.prompt,
      ...(this.groupInbox?.drained ? { group_previous_drained: true } : {}),
    }
    await this.store.createSessionLog(targetPhysicalId, [startEvent])

    this.state.segmentIndex++
    const newMessages: ChatMessage[] = []
    const existing = this.messages.find((m) => m.role === 'system')
    if (existing) newMessages.push(existing)
    newMessages.push({ role: 'user', name: '__compaction_summary__', content: handoff.prompt })
    this.messages = newMessages
    // Previous usage describes the old segment, not the continuation prompt.
    this.lastInference = undefined
    this.reflectionInput = this.reflectionReady = undefined
    if (this.reflection) {
      this.reflection.omitted = 0
      this.reflection.imported = false
    }
    this.usage = undefined
    this.state.lastKnownTokens = 0
    await this.saveState()

    this.bus.emit('session.handoff', {
      sessionId: this.id,
      sourceSessionId: sourcePhysicalId,
      targetSessionId: targetPhysicalId,
    })

    return handoff
  }

  // ── Debounced sleep check ──────────────────────────────────────────────

  /**
   * (Re)schedule the sleep timer. Fires at
   * `lastActivityAt + sleepInactivityMs`; puts the session to sleep
   * (compacts if over threshold; session memory is retained).
   */
  private scheduleSleepCheck(llm: LlmRuntimeConfig): void {
    // Do not discard runtime dispatch state for saved inputs that a resumed
    // turn can still include (for example after cancellation before dispatch).
    if (!this.sleepInactivityMs || !this.accepting || this.compacting || this.turn || this.inbox.length || this.savedWebInputs.size) return
    if (this.sleepTimer) clearTimeout(this.sleepTimer)

    const lastActive = this.state.lastActivityAt
      ? new Date(this.state.lastActivityAt).getTime()
      : Date.now()
    const delay = Math.max(
      0,
      (lastActive + this.sleepInactivityMs) - Date.now(),
    )

    this.sleepTimer = setTimeout(() => {
      this.sleepTimer = null
      this.pushEvent({ type: 'sleep', llm })
    }, delay)
  }
}

class SessionTurn {
  readonly settled = Promise.withResolvers<void>()
  abortController: AbortController = new AbortController()
  steerQueue: Array<{ type: 'message'; msg: SessionMessageInput; llm: LlmRuntimeConfig }> = []
  executingTools = false
  message: SessionInput

  constructor(currentMsg: SessionInput) {
    this.message = currentMsg
  }

  abort(): void {
    this.abortController.abort()
  }
}
