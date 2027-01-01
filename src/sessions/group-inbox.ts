import type { ChatMessage } from '../providers/provider.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionState, SessionStore } from './session-store.ts'

/** A projection of the platform log, not a second mailbox. Only a live, authorized
 * input can start a turn. The same reducer feeds cold activation and a hot Session. */
export class GroupInbox {
  private readonly pending = new Map<string, ChatMessage>()
  private readonly backgroundIds = new WeakMap<ChatMessage, string>()

  constructor(private readonly limit: number) {}

  receive(id: string, message: ChatMessage): void {
    this.pending.set(id, message)
    if (this.pending.size > this.limit) this.pending.delete(this.pending.keys().next().value!)
  }

  /** Replace a pending reference with the prepared media. A download can finish
   * after a later mention consumed the text: append only the newly available
   * parts at the next boundary, without rewriting an existing model prefix. */
  enrich(id: string, message: ChatMessage): void {
    if (this.pending.has(id)) {
      this.pending.set(id, message)
    } else if (Array.isArray(message.content) && message.content.length > 2) {
      const [sender, , ...attachments] = message.content
      this.receive(id, { ...message, content: [sender!, { type: 'text', text: 'Attachments for the earlier group message.' }, ...attachments] })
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

  /** A slow download or buffered processor may finish after a later mention.
   * If its body was already presented as background, promote it by reference
   * without repeating the text or consuming receipts after that later mention. */
  admit(id: string, message: ChatMessage, history: ChatMessage[]): ChatMessage[] {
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
      this.receive(row.channel_input_id, { role: 'user', content, name, timestamp })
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
  async restorePrevious(store: Pick<SessionStore, 'readSessionLog' | 'readFirstRecord'>, state: SessionState): Promise<void> {
    let first = state.segmentIndex
    while (first > 0) {
      const start = await store.readFirstRecord(physicalSessionId(state, first))
      if (start?.context_reset === true) break
      first--
    }
    for (let segment = 0; segment < state.segmentIndex; segment++) {
      for await (const row of store.readSessionLog(physicalSessionId(state, segment))) {
        this.replay(row, segment < first)
      }
    }
  }
}
