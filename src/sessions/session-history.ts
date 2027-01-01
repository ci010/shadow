import { trace } from '@opentelemetry/api'
import { isDisplayDuplicate } from '../channels/recorded-input.ts'
import { PASSIVE_CHANNEL_PREFIX } from '../channels/passive-contract.ts'
import { Span } from '../otel/tracing.ts'
import type { ChatMessage } from '../providers/provider.ts'
import type { CommandReceipt } from '../slash-commands/receipt.ts'
import { sanitizeToolPairs, truncatePreservingToolPairs } from '../utils/messages.ts'
import { ConversationLogRead } from './conversation-log.ts'
import { delegationOwner } from './execution-scope.ts'
import { GroupInbox } from './group-inbox.ts'
import type { SessionTurnFact } from './input.ts'
import type { HistoryQuery, HistoryResult } from './ports.ts'
import { parseResponseContext, reconcileResponseContinuity } from './response-context.ts'
import { isRuntimeContextEvent, isSessionLocalSnapshot } from './runtime-context-contract.ts'
import { ownsPhysicalSegment, physicalSessionId } from './session-identity.ts'
import type { SessionState, SessionStore } from './session-store.ts'

const MAX_HISTORY = 2000

/**
 * Strip the leading `<sender .../>` or `<event .../>` metadata tag that is
 * prepended to every inbound user message, returning just the human text.
 */
function stripMetaTag(text: string): string {
  return text.replace(/^\s*<(?:sender|event)\b[^>]*\/>\s*/, '').trim()
}

type HistoryStore = Pick<SessionStore, 'readSessionLog' | 'readFirstRecord' | 'readArchivedState' |
  'queryConversationArchives' | 'isConversationArchived' | 'readArchivedLogRange'>
interface HistoryHost {
  projectId?: string
  resolveIdentity(id: string): string
  liveState(id: string): SessionState | null
  activeHistory(id: string): ChatMessage[] | undefined
  listHistoryStates(): Promise<SessionState[]>
  assertSessionFolder(state: SessionState): void
}

/** Project-scoped reads only. No registry mutations, Session activation or delivery. */
export class SessionHistory {
  constructor(private readonly store: HistoryStore, private readonly host: HistoryHost) {}

  /** History only: never inserts into live maps or grants execution admission. */
  async readSessionState(sessionId: string): Promise<SessionState | null> {
    sessionId = this.host.resolveIdentity(sessionId)
    const state = this.host.liveState(sessionId) ?? await this.store.readArchivedState?.(sessionId) ?? null
    if (state && this.host.projectId && state.projectId !== this.host.projectId) return null
    return state
  }

  async assertHistoricalFolderAccess(sessionId: string): Promise<void> {
    sessionId = this.host.resolveIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    if (!state) throw new Error('Historical session not found')
    const visited = new Set<string>()
    let current: SessionState | null = state
    while (current && !visited.has(current.sessionId)) {
      visited.add(current.sessionId)
      this.host.assertSessionFolder(current)
      const owner = delegationOwner(current)
      current = owner ? await this.readSessionState(owner) : null
    }
  }

  /** Never enumerate cold states into navigation or runtime caches. */
  async queryConversationArchives(query: { cursor?: string; limit?: number } = {}) {
    if (!this.store.queryConversationArchives) return { items: [] }
    return this.store.queryConversationArchives({ ...query, projectId: this.host.projectId })
  }

  async readConversationArchive(sessionId: string): Promise<SessionState | null> {
    sessionId = this.host.resolveIdentity(sessionId)
    if (!await this.store.isConversationArchived?.(sessionId)) return null
    const state = await this.readSessionState(sessionId)
    if (!state) return null
    await this.assertHistoricalFolderAccess(sessionId)
    return state
  }

  /** Raw-record coordinates preserve exact historical references; no model-history
   * reconstruction, tool-pair sanitization or whole-transcript materialization. */
  async readConversationArchiveRecords(sessionId: string, segmentIndex: number, offset: number, limit: number) {
    sessionId = this.host.resolveIdentity(sessionId)
    if (!Number.isSafeInteger(segmentIndex) || segmentIndex < 0 || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid archive record range')
    const state = await this.readConversationArchive(sessionId)
    if (!state || segmentIndex > state.segmentIndex) return null
    return await this.store.readArchivedLogRange?.(physicalSessionId(state, segmentIndex), offset, limit) ?? null
  }

  /** Get the first user message content for a session (used as title). */
  async getFirstUserMessage(sessionId: string, knownState?: SessionState): Promise<string | null> {
    sessionId = this.host.resolveIdentity(sessionId)
    const state = knownState ?? await this.readSessionState(sessionId)
    if (!state) return null
    const physicalId = physicalSessionId(state, 0)
    for await (const parsed of this.store.readSessionLog(physicalId)) {
      if (parsed.role === 'user' && parsed.name !== '__compaction_summary__' && !isRuntimeContextEvent({
        role: 'user',
        name: typeof parsed.name === 'string' ? parsed.name : undefined,
        content: Array.isArray(parsed.content) ? parsed.content : [],
      })) {
        const content = parsed.content
        if (typeof content === 'string') {
          const text = stripMetaTag(content)
          return text || null
        }
        if (Array.isArray(content)) {
          for (const p of content as Array<{ type: string; text?: string }>) {
            if (p.type !== 'text' || !p.text) continue
            const text = stripMetaTag(p.text)
            if (text) return text
          }
        }
        return null
      }
    }
    return null
  }

  /** Last persisted execution receipt, shared by the JSONL and SQLite stores. */
  @Span('session.getExecutionResult')
  async getExecutionResult(sessionId: string): Promise<SessionTurnFact | undefined> {
    sessionId = this.host.resolveIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    if (!state) return undefined
    let result: SessionTurnFact | undefined
    for await (const record of this.store.readSessionLog(physicalSessionId(state))) {
      if (record.execution_receipt) result = record.execution_receipt as SessionTurnFact
    }
    return result
  }

  /**
   * Get conversation history for a session.
   *
   * Covers logical sessions (full handoff chain), physical segments,
   * shallow (current segment only), and pagination — all via options.
   */
  @Span('session.getHistory')
  async getHistory(
    sessionId: string,
    query?: HistoryQuery,
    log?: ConversationLogRead,
  ): Promise<HistoryResult> {
    sessionId = this.host.resolveIdentity(sessionId)
    trace.getActiveSpan()?.setAttributes({ sessionId })

    let { physicalId, offset, pageSize, maxMessages = MAX_HISTORY, shallow, executionOnly = false } =
      query ?? {}
    let messages: ChatMessage[]
    if (physicalId) physicalId = this.host.resolveIdentity(physicalId)

    if (physicalId && this.host.projectId) {
      const supplied = await this.readSessionState(sessionId)
      const first = supplied ? undefined : await this.store.readFirstRecord(physicalId)
      const owner = supplied ?? (typeof first?.sessionId === 'string' ? await this.readSessionState(first.sessionId) : null)
      const ownsSegment = (state: SessionState) => state.projectId === this.host.projectId && ownsPhysicalSegment(state, physicalId)
      if (!(owner ? ownsSegment(owner) : (await this.host.listHistoryStates()).some(ownsSegment))) {
        throw new Error('Physical history does not belong to this Project session')
      }
    }
    if (physicalId) {
      // Physical segment — parse that single segment, no chain traversal
      const raw = await this.parseSessionLog(physicalId, { executionOnly, log })
      messages = sanitizeToolPairs(raw)
    } else if (shallow) {
      // Shallow — current physical segment only (no parent/fork chain)
      const state = await this.readSessionState(sessionId)
      if (!state) return { messages: [], total: 0 }
      const raw = await this.parseSessionLog(physicalSessionId(state), { executionOnly, log })
      messages = sanitizeToolPairs(raw)
    } else if (sessionId.startsWith(PASSIVE_CHANNEL_PREFIX)) {
      // Channel receipt history is one durable conversation across context
      // epochs. Never replace it with an active model's admitted-only buffer.
      const state = await this.readSessionState(sessionId)
      if (!state) return {messages: [], total: 0}
      if (executionOnly && state.channelSource && state.channelSource.kind !== 'direct') {
        const inbox = new GroupInbox()
        await inbox.restorePrevious(this.store, state)
        const raw = await this.parseSessionLog(physicalSessionId(state), { executionOnly: true, log, groupInbox: inbox })
        messages = sanitizeToolPairs([...raw, ...inbox.before()])
      } else {
        messages = []
        const visibleIds = executionOnly ? undefined : new Set<string>()
        for (let segment = 0; segment <= state.segmentIndex; segment++) {
          const raw = await this.parseSessionLog(physicalSessionId(state, segment), { executionOnly, log, visibleIds })
          for (const message of sanitizeToolPairs(raw)) messages.push(message)
        }
      }
    } else {
      // Full logical chain (with active session fast path)
      const active = this.host.activeHistory(sessionId)
      if (active) {
        messages = active
      } else {
        const state = await this.readSessionState(sessionId)
        if (!state) return { messages: [], total: 0 }
        const forkInfo = state.segmentIndex === 0 && state.parent?.physicalId && state.parent.index
          ? {
            parentPhysicalId: state.parent.physicalId,
            forkAt: state.parent.index,
          }
          : undefined
        const raw = await this.parseSessionLog(physicalSessionId(state), { forkInfo, log })
        messages = sanitizeToolPairs(raw)
      }
    }

    messages = reconcileResponseContinuity(messages).messages
    if (!physicalId && !shallow) messages = truncatePreservingToolPairs(messages, maxMessages)
    const total = messages.length
    if (offset != null && pageSize != null) {
      const start = offset < 0 ? Math.max(0, total + offset) : offset
      return { messages: messages.slice(start, start + pageSize), total }
    }
    return { messages, total }
  }

  /** Receipts belong to this segment, not inherited/forked model history. */
  async getCommandResults(sessionId: string, physicalId?: string, log?: ConversationLogRead): Promise<CommandReceipt[]> {
    sessionId = this.host.resolveIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    const id = physicalId ?? (state ? physicalSessionId(state) : undefined)
    if (!id) return []
    // Active chats use in-memory history, so they still need one durable scan.
    if (log?.physicalId !== id) log = new ConversationLogRead(id)
    if (!log.complete) {
      for await (const record of this.store.readSessionLog(id)) log.observe(record, MAX_HISTORY)
      log.complete = true
    }
    return log.results()
  }

  /** Resume/retry must keep unfinished tool calls. Display history would sanitize
   * them away. Group background remains queued until the next admitted turn. */
  async forActivation(sessionId: string, state: SessionState, continuing: boolean, trackOffset: boolean) {
    const groupInbox = state.channelSource && state.channelSource.kind !== 'direct' ? new GroupInbox() : undefined
    if (groupInbox) await groupInbox.restorePrevious(this.store, state)
    const loaded = sessionId.startsWith(PASSIVE_CHANNEL_PREFIX)
      ? await this.parseSessionLog(physicalSessionId(state), { executionOnly: true, groupInbox })
      : continuing
      ? await this.parseSessionLog(physicalSessionId(state), {
        forkInfo: state.segmentIndex === 0 && state.parent?.physicalId && state.parent.index != null
          ? { parentPhysicalId: state.parent.physicalId, forkAt: state.parent.index }
          : undefined,
      })
      : (await this.getHistory(sessionId, trackOffset || state.channelBoundary || state.serviceGeneration ? { shallow: true } : undefined)).messages
    const history = trackOffset || groupInbox ? truncatePreservingToolPairs(loaded, MAX_HISTORY) : loaded
    return { history, loaded, groupInbox }
  }

  /** A fork inherits a bounded prefix of its parent's raw records, never the
   * parent's display receipts or local runtime snapshots. */
  private async parseSessionLog(
    id: string,
    options: {
      maxRecords?: number
      forkInfo?: { parentPhysicalId: string; forkAt: number }
      executionOnly?: boolean
      log?: ConversationLogRead
      groupInbox?: GroupInbox
      visibleIds?: Set<string>
    },
  ): Promise<ChatMessage[]> {
    const { maxRecords, forkInfo, executionOnly, groupInbox, visibleIds } = options
    const physicalId = this.host.resolveIdentity(id)
    const messages: ChatMessage[] = []
    let recordIndex = 0
    const log = maxRecords === undefined && options.log?.physicalId === physicalId ? options.log : undefined

    for await (const parsed of this.store.readSessionLog(physicalId)) {
      log?.observe(parsed, MAX_HISTORY)
      // Display-only receipts must not shift existing model-history fork offsets.
      if (parsed.event === 'command_result' || Object.hasOwn(parsed, 'input_request') || Object.hasOwn(parsed, 'yield_decision') || Object.hasOwn(parsed, 'yield_review')
        || Object.hasOwn(parsed, 'yield_invalidation') || Object.hasOwn(parsed, 'decision_input')) continue
      if (maxRecords != null && recordIndex >= maxRecords) break
      recordIndex++

      try {
        if (!executionOnly && isDisplayDuplicate(parsed)) continue
        const receiptId = parsed.channel_input_id
        if (visibleIds && typeof receiptId === 'string') {
          // Old silent archives could duplicate an earlier segment's receipt.
          if (visibleIds.has(receiptId)) continue
          visibleIds.add(receiptId)
        }
        if (groupInbox && (typeof receiptId === 'string' || parsed.channel_input_admitted)) {
          for (const message of groupInbox.replay(parsed, false, messages)) messages.push(message)
          continue
        }
        if (executionOnly && (parsed.channel_receipt === true || typeof receiptId === 'string')) continue
        if (executionOnly && parsed.channel_input_admitted && typeof parsed.channel_input_admitted === 'object') {
          const admitted = parsed.channel_input_admitted as { message?: ChatMessage }
          if (admitted.message?.role === 'user') messages.push(admitted.message)
          continue
        }
        const isMessage = typeof parsed.role === 'string'
        // Detect init context: summary_context on a start event (compacted session)
        const isSessionInit = typeof parsed.summary_context === 'string' &&
          typeof parsed.next_session_id !== 'string'

        if (isSessionInit) {
          messages.push({
            role: 'user',
            content: String(parsed.summary_context ?? ''),
            name: '__compaction_summary__',
          })
          continue
        }

        if (isMessage) {
          const event = parsed as unknown as ChatMessage
          const msg: ChatMessage = {
            role: event.role,
            content: event.content,
            reasoning_content: event.reasoning_content,
            reasoning_text: event.reasoning_text,
            provider_state: event.role === 'assistant'
              ? event.provider_state
              : undefined,
            ...(event.role === 'assistant' && event.name === 'native-video' && event.video_round ? { video_round: event.video_round } : {}),
            ...((event.role === 'user' || event.role === 'tool' && event.name === 'read') && Array.isArray(event.video_sources)
              ? { video_sources: event.video_sources } : {}),
            responseContext: event.role === 'assistant' ? parseResponseContext(parsed.responseContext) : undefined,
            tool_calls: event.tool_calls as ChatMessage['tool_calls'],
            tool_call_id: event.tool_call_id,
            name: event.name,
          }
          if (event.role === 'assistant' && event.usage) msg.usage = event.usage
          if (event.timestamp) msg.timestamp = event.timestamp
          messages.push(msg)
          continue
        }
      } catch { /* skip malformed */ }
    }

    if (log) log.complete = true

    // Fork: recursively load ancestor context up to the fork point
    if (forkInfo) {
      try {
        const parentMessages = await this.parseSessionLog(forkInfo.parentPhysicalId, { maxRecords: forkInfo.forkAt + 1 })
        // Apply the fork offset to raw history first; never rewrite the parent.
        return [...parentMessages.filter(message => !isSessionLocalSnapshot(message)), ...messages]
      } catch {
        // Parent session may have been deleted — continue with local messages only
      }
    }

    return messages
  }
}
