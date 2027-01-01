import { historyCoordinates } from '../../sessions/history-view.ts'
import { continuedUserInvolvement } from '../../sessions/response-context.ts'
import type { SessionReader } from '../../sessions/ports.ts'
import type { LearningSource } from './ledger.ts'

// Five old windows, allowing up to one window of slack for a natural boundary.
const ceiling = { characters: 60000, lines: 800, messages: 500 }
type Identity = Omit<LearningSource, 'offset' | 'end'>
type Point = { line: number; fullLine: number; characters: number; bytes: number }
const key = (source: Identity) => JSON.stringify([source.sessionId, source.physicalId, source.segmentIndex])

function range(start: Point, finish: Point) {
  const separator = start.line > 3 && finish.line > start.line ? 2 : 0
  return { offset: start.line, end: finish.line, fullOffset: start.fullLine, fullEnd: finish.fullLine,
    bytes: finish.bytes - start.bytes - separator, characters: finish.characters - start.characters - separator }
}

/** Run-local only. Cache sparse numeric boundaries, never histories, across selection and dispatch. */
export class ReflectionScan {
  private readonly started = performance.now()
  private readonly needed = new Map<string, Set<number>>()
  private readonly points = new Map<string, Map<number, Point>>()
  private segments = 0
  private messages = 0
  private characters = 0
  private lines = 0
  cacheHits = 0
  rechecks = 0
  full = false

  constructor(private readonly sessions: Pick<SessionReader, 'getHistory'>, private readonly signal: AbortSignal, pending: LearningSource[],
    readonly manual = false) {
    for (const source of pending) {
      const indices = this.needed.get(key(source)) ?? new Set<number>()
      indices.add(source.offset).add(source.end)
      this.needed.set(key(source), indices)
    }
  }

  stats(sources: LearningSource[]): {
    segments: number; messages: number; selectedMessages: number; overviewBytes: number; durationMs: number
    cacheHits?: number; rechecks?: number
  } {
    return { segments: this.segments, messages: this.messages, cacheHits: this.cacheHits, rechecks: this.rechecks,
      selectedMessages: sources.reduce((n, s) => n + s.end - s.offset, 0),
      overviewBytes: sources.reduce((n, s) => n + this.rangeFor(s).bytes, 0),
      durationMs: Math.round(performance.now() - this.started) }
  }

  has(source: LearningSource) { return this.points.has(key(source)) }

  rangeFor(source: LearningSource) {
    const points = this.points.get(key(source))
    const start = points?.get(source.offset), finish = points?.get(source.end)
    if (!start || !finish) throw new Error('Pinned reflection range no longer exists in physical history')
    return range(start, finish)
  }

  /** Without a fresh offset only reconstruct requested legacy/retry coordinates. */
  async load(identity: Identity, stable: () => boolean, fresh?: { offset: number; limit: number; first: boolean; observed(total: number): void }): Promise<LearningSource | undefined> {
    this.signal.throwIfAborted()
    const { messages, total } = await this.sessions.getHistory(identity.sessionId,
      { physicalId: identity.physicalId, maxMessages: Number.MAX_SAFE_INTEGER })
    this.signal.throwIfAborted()
    this.segments++
    this.messages += messages.length
    const points = new Map<number, Point>()
    this.points.set(key(identity), points)
    if (!stable()) return
    if (messages.length !== total) throw new Error('Incomplete reflection history snapshot')
    fresh?.observed(total)
    const needed = this.needed.get(key(identity))
    const offset = fresh?.offset ?? total
    if (offset >= total && !needed) return
    const available = Math.min(total, fresh?.limit ?? total)
    const limit = Math.min(available, offset + ceiling.messages)
    let lastNeeded = 0
    for (const index of needed ?? []) lastNeeded = Math.max(lastNeeded, index)
    let index = 0, end = offset, turn = offset, phase = offset
    let capped = false
    for (const point of historyCoordinates(messages, identity.physicalId)) {
      // A later pending reservation may still need dispatch coordinates. Never
      // count it toward the fresh range, even while indexing its endpoint.
      const selecting = fresh && index >= offset && index <= limit && !capped
      if (needed?.has(index) || selecting) points.set(index, point)
      if (fresh && selecting && index > offset) {
        const size = range(points.get(offset)!, point)
        if (this.characters + size.characters > ceiling.characters || this.lines + size.end - size.offset > ceiling.lines) {
          capped = true
          // An atomic oversized message must make progress, but in isolation.
          if (fresh.first && end === offset) end = index
        } else {
          end = index
          const previous = messages[index - 1]
          if (previous.role === 'assistant' && !previous.tool_calls?.length) phase = end
          const next = messages[index]
          if (next?.role === 'user' && continuedUserInvolvement([next])) turn = end
        }
      }
      if (index >= lastNeeded && (offset >= total || index >= limit || capped)) break
      index++
    }
    if (!fresh || offset >= total) return
    this.full = end < available
    if (end === offset) return
    if (this.full) {
      const floor = offset + Math.ceil((end - offset) * 0.8)
      if (turn >= floor) end = turn
      else if (phase >= floor) end = phase
    }
    const source = { ...identity, offset, end }
    const size = this.rangeFor(source)
    this.characters += size.characters
    this.lines += size.end - size.offset
    this.full ||= this.characters >= ceiling.characters || this.lines >= ceiling.lines
    return source
  }
}
