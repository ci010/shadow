import { mediaLimits, type NativeMedia } from './native-media.ts'
import type { ChatMessage } from './provider.ts'

// Raw media never enters a ChatMessage. The markers survive the adapter's
// object spreads, but not JSON serialization, storage, or a new agent turn.
const sourceKey = Symbol('video source')
const observationKey = Symbol('video observation')
type Projected = ChatMessage & { [sourceKey]?: symbol, [observationKey]?: string }
type Exchange = { items: unknown[], bytes: number, calls: string[] }
const replayLimit = 12 * 1024 * 1024
export const maxVideoContinuations = 16

/** Decoder capabilities belong to the exact admitted user attachment or read
 * result. Completed Responses exchanges belong to local native tool call IDs.
 * Neither a path nor a video ID read out of history can grant file access. */
export class NativeVideoTurn {
  readonly #videos = new Map<NativeMedia, string>()
  readonly #labels = new WeakMap<NativeMedia, string>()
  readonly #sources = new Map<ChatMessage, symbol>()
  readonly #references = new Map<symbol, string[]>()
  readonly #exchanges = new Map<string, Exchange>()
  #scope?: string
  #anchor?: ChatMessage
  #position = 0
  #sequence = 0
  #bytes = 0
  #continuations = 0

  get bytes() { return this.#bytes }
  get active() { return this.#videos.size > 0 }
  get sources() { return [...this.#videos.keys()] }
  get exhausted() { return this.#continuations >= maxVideoContinuations }

  [Symbol.dispose]() {
    this.#videos.clear()
    this.#sources.clear()
    this.#references.clear()
    this.#exchanges.clear()
    this.#anchor = undefined
    this.#bytes = 0
  }

  takeRound() {
    if (this.exhausted) throw new Error('Native video continuation limit reached for this turn.')
    this.#continuations++
  }

  release() { this[Symbol.dispose]() }

  /** Invalidate on history replacement, handoff or a changed access scope. */
  checkScope(scope: string, history: readonly ChatMessage[]) {
    const changed = (this.#scope !== undefined && scope !== this.#scope) ||
      (this.#anchor !== undefined && history[this.#position - 1] !== this.#anchor)
    if (changed) this.release()
    this.#scope = scope
    this.#position = history.length
    this.#anchor = history.at(-1)
    return changed
  }

  admit(batch: readonly { source: NativeMedia, message: ChatMessage }[]) {
    if (batch.length > mediaLimits.attachments) throw new Error('Send at most eight audio or video attachments at a time.')
    if (this.#videos.size + batch.length > mediaLimits.attachments) this.release()
    for (const { source, message } of batch) {
      if (source.kind !== 'video') continue
      if (this.exhausted) throw new Error('Native video continuation limit reached. Read again in a new turn.')
      const id = this.label(source)
      this.#videos.set(source, id)
      const key = this.#sources.get(message) ?? Symbol()
      this.#sources.set(message, key)
      const refs = this.#references.get(key) ?? []
      refs.push(id)
      this.#references.set(key, refs)
    }
  }

  /** A read can name its source before publication, but only admit binds it. */
  label(source: NativeMedia) {
    const existing = this.#labels.get(source)
    if (existing) return existing
    const label = `video_${++this.#sequence}`
    this.#labels.set(source, label)
    return label
  }

  id(source: NativeMedia) {
    const id = this.#videos.get(source)
    if (!id) throw new Error('Video is not bound to this turn.')
    return id
  }

  projectSource(original: ChatMessage, projected: ChatMessage): Projected {
    const key = this.#sources.get(original)
    return key ? { ...projected, [sourceKey]: key } : projected
  }

  references(message: Projected): readonly string[] {
    const key = message[sourceKey]
    return key ? this.#references.get(key) ?? [] : []
  }

  observation(id: string, summary: string): Projected {
    return { role: 'assistant', content: summary, [observationKey]: id }
  }

  /** A whole exchange is indivisible, including interleaved reasoning and
   * deferred function items. A partial history uses the ordinary summaries. */
  exchange(messages: readonly Projected[], index: number): Exchange | undefined {
    const id = messages[index][observationKey]
    const group = id && this.#exchanges.get(id)
    if (!group || !group.calls.every((call, i) => messages[index + i]?.[observationKey] === call)) return
    return group
  }

  retain(calls: string[], items: unknown[]) {
    if (!calls.length || !items.length) return
    const bytes = Buffer.byteLength(JSON.stringify(items))
    if (bytes > replayLimit) return
    for (const [key, old] of this.#exchanges) {
      if (this.#bytes + bytes <= replayLimit) break
      this.#bytes -= old.bytes
      this.#exchanges.delete(key)
    }
    this.#exchanges.set(calls[0], { items, calls, bytes })
    this.#bytes += bytes
  }
}
