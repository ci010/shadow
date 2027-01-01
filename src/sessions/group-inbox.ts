import type { ChatMessage } from '../providers/provider.ts'
import { estimateMessageTokens, estimateTokens } from '../utils/estimate-tokens.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionState, SessionStore } from './session-store.ts'

/** A projection of the platform log, not a second mailbox. Only a live, authorized
 * input can start a turn. The same reducer feeds cold activation and a hot Session. */
export class GroupInbox {
  private readonly pending = new Map<string, ChatMessage>()
  private readonly backgroundIds = new WeakMap<ChatMessage, string>()
  private readonly supplements = new WeakSet<ChatMessage>()

  // Only the idle live cache is bounded. Never evict a message from the
  // execution projection just because it arrived before an arbitrary cutoff.
  private spilled = false
  private duringReload?: Array<() => void>

  constructor(private readonly cacheLimit = 2000) {}

  /** Called only after the authoritative event has been appended. */
  observe(id: string, message: ChatMessage, media = false): void {
    const apply = () => { if (media) this.enrich(id, message); else this.pending.set(id, message) }
    if (this.duringReload) { this.duringReload.push(apply); return }
    if (this.spilled) return
    apply()
    if (this.pending.size > this.cacheLimit) {
      this.pending.clear()
      this.spilled = true
    }
  }

  /** Only an authorized turn pays for a cache miss. Its trigger is already
   * durable. Concurrent arrivals may straddle the reader's EOF; reapplying
   * those updates by platform ID preserves order and does not consume them. */
  async admitLive(id: string, message: ChatMessage, history: ChatMessage[],
    store: Pick<SessionStore, 'readSessionLog' | 'readFirstRecord'>, state: SessionState): Promise<ChatMessage[]> {
    if (!this.spilled) return this.admit(id, message, history)
    const updates: Array<() => void> = []
    this.duringReload = updates
    try {
      await this.restorePrevious(store, state)
      for await (const row of store.readSessionLog(physicalSessionId(state))) this.replay(row)
      for (const apply of updates) apply()
      this.spilled = false
      return this.admit(id, message, history)
    } finally {
      this.duringReload = undefined
      if (this.spilled) this.pending.clear()
    }
  }

  /** Keep the source segment itself: a receipt can race handoff publication. */
  get drained() { return !this.spilled && !this.pending.size }

  /** Replace a pending reference with the prepared media. A download can finish
   * after a later mention consumed the text: append only the newly available
   * parts at the next boundary, without rewriting an existing model prefix. */
  private enrich(id: string, message: ChatMessage): void {
    const pending = this.pending.get(id)
    if (pending && !this.supplements.has(pending)) {
      this.pending.set(id, message)
    } else if (Array.isArray(message.content) && message.content.length > 2) {
      const [sender, , ...attachments] = message.content
      const supplement: ChatMessage = { ...message, content: [sender!, { type: 'text', text: 'Attachments for the earlier group message.' }, ...attachments] }
      this.supplements.add(supplement)
      this.pending.set(id, supplement)
    }
  }

  /** The trigger itself is appended by the normal turn path, with live metadata.
   * Receipts arriving after it wait for a later turn, even while tools are running. */
  before(trigger?: string): ChatMessage[] {
    if (trigger !== undefined && !this.pending.has(trigger)) return []
    const result: ChatMessage[] = []
    for (const [id, message] of this.pending) {
      this.pending.delete(id)
      if (id === trigger) break
      // Preserve the two-block sender/body envelope; group background is not a request.
      const first = Array.isArray(message.content) ? message.content[0] : undefined
      if (first?.type === 'text' && first.text.startsWith('<sender ') && Array.isArray(message.content)) {
        result.push({ ...message, content: [{ ...first, text: first.text.replace(/^<sender /, '<sender context-only="true" ') }, ...message.content.slice(1)] })
      } else result.push(message)
      this.backgroundIds.set(result.at(-1)!, id)
    }
    return result
  }

  /** Only window the provider view. The journal and execution history retain
   * every receipt. Never drop an admitted request, tool pair or system event.
   * The normal provider/compaction path handles oversized non-background input. */
  modelWindow(history: ChatMessage[], window?: number, output = 0): ChatMessage[] {
    if (!window || window <= 0) return history
    const budget = output > 0 && output < window ? window - output : window
    let excess = estimateTokens(history) - budget
    if (excess <= 0) return history
    const notice: ChatMessage = { role: 'user', content: '[Group context only: earlier background messages exceed the model window and remain in session history.]' }
    excess += estimateTokens([notice])
    let omitted = false
    const result: ChatMessage[] = []
    for (const item of history) {
      if (excess > 0 && this.backgroundIds.has(item)) {
        if (!omitted) result.push(notice)
        omitted = true
        excess -= estimateMessageTokens(item)
      } else result.push(item)
    }
    return omitted ? result : history
  }

  /** A slow download or buffered processor may finish after a later mention.
   * If its body was already presented as background, promote it by reference
   * without repeating the text or consuming receipts after that later mention. */
  private admit(id: string, message: ChatMessage, history: ChatMessage[]): ChatMessage[] {
    if (this.pending.has(id)) return [...this.before(id), message]
    if (!Array.isArray(message.content) || !history.some(item => this.backgroundIds.get(item) === id)) return [message]
    const [sender, , ...attachments] = message.content
    if (sender?.type !== 'text') return [message]
    return [{ ...message, content: [sender, { type: 'text', text: `The earlier group message with ID ${JSON.stringify(id)} is now the current request.` }, ...attachments] }]
  }

  /** Reduce the same events on restart as on the live path. Only transport
   * receipts may cross a BOT change, never prior admissions or downloaded media. */
  replay(row: Record<string, unknown>, previousBinding = false, history: ChatMessage[] = []): ChatMessage[] {
    if (row.role === 'user' && typeof row.channel_input_id === 'string' && (!previousBinding || row.channel_receipt === true)) {
      const { content, name, timestamp } = row as unknown as ChatMessage
      this.pending.set(row.channel_input_id, { role: 'user', content, name, timestamp })
    }
    const admitted = row.channel_input_admitted as { id?: string; message?: ChatMessage; silent?: boolean } | undefined
    if (!previousBinding && typeof admitted?.id === 'string' && admitted.message?.role === 'user') {
      if (!admitted.silent) return this.admit(admitted.id, admitted.message, history)
      this.enrich(admitted.id, admitted.message)
    }
    return []
  }

  /** A summary covers already consumed messages, not receipts received during
   * a turn or compaction. Recover the pending tail from durable events instead
   * of taking a racy snapshot while the transport can still append to a segment. */
  async restorePrevious(store: Pick<SessionStore, 'readSessionLog' | 'readFirstRecord'>, state: SessionState, full = false): Promise<void> {
    let from = 0
    let first = state.segmentIndex
    while (first > 0) {
      const start = await store.readFirstRecord(physicalSessionId(state, first))
      // Rebinding invalidates all older checkpoints: the new BOT is entitled
      // to raw receipts, never the former BOT's admissions or prepared media.
      if (start?.context_reset === true) break
      if (!full && start?.group_previous_drained === true && typeof start.summary_context === 'string'
        && start.previous_physical_id === physicalSessionId(state, first - 1)) {
        first--
        from = first
        break
      }
      first--
    }
    for (let segment = from; segment < state.segmentIndex; segment++) {
      for await (const row of store.readSessionLog(physicalSessionId(state, segment))) {
        this.replay(row, segment < first)
      }
      // A residual after a drained boundary could be a racing receipt OR
      // an enrichment of an older caption. Only full replay can tell them apart.
      if (from > 0 && segment === from && this.pending.size) {
        this.pending.clear()
        return this.restorePrevious(store, state, true)
      }
    }
  }
}
