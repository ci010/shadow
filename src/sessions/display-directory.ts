import { isDisplayDuplicate } from '../channels/recorded-input.ts'
import type { ChatMessage } from '../providers/provider.ts'
import { HISTORY_INITIAL_WINDOW_SIZE } from '../shared/history-wire.ts'
import type { ConversationLogRead } from './conversation-log.ts'
import { historyMessage, isHistoryControl } from './history-record.ts'
import type { SessionStore } from './session-store.ts'

const STRIDE = 64
const MAX_BYTES = 8 * 1024 * 1024
const PER_SEGMENT = 1024 * 1024

type Store = Pick<SessionStore, 'displayLogVersion' | 'readSessionLog'>
type Row = Record<string, unknown>
interface Point {
  cursor: number
  visible: number
  total: number
  unfinished: boolean
  side: string[]
  bytes: number
}
interface Directory {
  lineage: string
  visible: number
  points: Point[]
  bytes: number
}

// Only evidence needed by ConversationLogRead. An assistant without usage
// neither updates the last prompt count nor contributes to legacy cost.
function evidence(row: Row): string | undefined {
  const command = row.event === 'command_result'
  if (!command && row.type !== 'model_usage' && !(row.role === 'assistant' && row.usage)) return
  const context = row.responseContext as { responseId?: unknown } | undefined
  return JSON.stringify({ ...(command ? { event: row.event, receipt: row.receipt } : {}),
    type: row.type, role: row.role, id: row.id, sessionId: row.sessionId,
    usage: row.usage, responseContext: context && { responseId: context.responseId } })
}

/** Store-local seek hints, never a transcript or an authorization cache. A
 * checkpoint closes all tool pairs and remembers the user-participation bit
 * across the cut. Noncanonical sequences keep using the full projector. */
export class DisplayDirectory {
  private readonly cache = new Map<string, Directory>()
  private readonly building = new Map<string, Promise<void>>()
  private bytes = 0

  constructor(private readonly store: Store, private readonly receiptLimit: number) {}

  private replace(id: string, entry?: Directory) {
    this.bytes -= this.cache.get(id)?.bytes ?? 0
    this.cache.delete(id)
    if (!entry) return
    this.cache.set(id, entry)
    this.bytes += entry.bytes
    while (this.bytes > MAX_BYTES || this.cache.size > 128) this.replace(this.cache.keys().next().value!)
  }

  async read(log: ConversationLogRead, sideOnly = false): Promise<ChatMessage[] | undefined> {
    if (!log.window || !this.store.displayLogVersion) return
    const id = log.physicalId
    // Concurrent first opens share only the directory construction. Each
    // waiter revalidates and reads its own authorized window and detached data.
    const building = this.building.get(id)
    if (building) await building
    const gate = !this.cache.has(id) && !building ? Promise.withResolvers<void>() : undefined
    if (gate) this.building.set(id, gate.promise)
    try { return await this.scan(log, sideOnly) }
    finally {
      if (gate) { this.building.delete(id); gate.resolve() }
    }
  }

  private async scan(log: ConversationLogRead, sideOnly: boolean) {
    const id = log.physicalId, window = log.window!
    const version = await this.store.displayLogVersion!(id)
    const prior = this.cache.get(id)
    if (!version || prior?.lineage !== version.lineage) this.replace(id)
    if (!version) return
    const cached = this.cache.get(id)
    const length = cached?.visible ?? 0
    // A pinned offset outside the old suffix may become valid after append.
    // Starting at the old recent window is safe for both outcomes.
    const target = sideOnly ? length : window.from !== undefined && window.from <= length
      ? window.from : Math.max(0, length - HISTORY_INITIAL_WINDOW_SIZE)
    const points: Point[] = []
    for (const point of cached?.points ?? []) {
      if (point.visible > target) break
      points.push(point)
      for (const item of point.side) log.observe(JSON.parse(item), this.receiptLimit)
    }
    const base = points.at(-1)
    let total = base?.total ?? 0, visible = base?.visible ?? 0
    let bytes = base?.bytes ?? id.length * 2 + 128
    let side: string[] = []
    let cursor = 0, previous = base?.cursor ?? 0
    const options = { after: base?.cursor, position: (next: number) => { cursor = next } }
    const messages: ChatMessage[] = []
    const open = new Set<string>()
    let cut = base
    let unfinished = base?.unfinished ?? false, safe = true
    for await (const row of this.store.readSessionLog(id, options)) {
      if (!Number.isSafeInteger(cursor) || cursor <= previous) safe = false
      previous = cursor
      log.observe(row, this.receiptLimit)
      if (safe) {
        const item = evidence(row)
        if (item) {
          bytes += 32 + item.length * 2
          if (bytes <= PER_SEGMENT) side.push(item)
        }
      }
      if (isHistoryControl(row) || isDisplayDuplicate(row)) continue
      let message: ChatMessage | undefined
      try { message = historyMessage(row) } catch { continue } // same tolerant display decoder as full history
      if (!message) continue
      if (!sideOnly) messages.push(message)
      if (!safe) continue
      total++
      if (message.role !== 'system') visible++
      if (message.role === 'assistant') {
        if (message.tool_calls?.length) {
          if (!Array.isArray(message.tool_calls)) { safe = false; continue }
          for (const call of message.tool_calls) {
            if (!call?.id || open.has(call.id)) safe = false
            else open.add(call.id)
          }
          // Same transition as reconcileResponseContinuity, without retaining the message.
          unfinished = !!message.responseContext && (unfinished || message.responseContext.userInvolved)
        } else unfinished = false
      } else if (message.role === 'tool' && (!message.tool_call_id || !open.delete(message.tool_call_id))) safe = false
      if (visible - (points.at(-1)?.visible ?? 0) >= STRIDE && !open.size && bytes <= PER_SEGMENT) {
        bytes += 128
        points.push({ cursor, total, visible, side, bytes, unfinished })
        side = []
        // Cold opens still have to establish coordinates and side evidence.
        // Drop whole proven blocks once they cannot belong to the requested
        // suffix. Do not retain the entire transcript just to slice it later.
        const candidate = points.at(-3)
        if (!sideOnly && candidate && candidate.total > (cut?.total ?? 0)
          && candidate.visible <= visible - HISTORY_INITIAL_WINDOW_SIZE
          && (window.from === undefined || candidate.visible <= window.from)) {
          messages.splice(0, candidate.total - (cut?.total ?? 0))
          cut = candidate
        }
      }
    }
    const end = await this.store.displayLogVersion!(id)
    const stable = end?.stamp === version.stamp && end.lineage === version.lineage
    if (version.lineage !== end?.lineage || (cut && (!safe || open.size || visible < length))) {
      // Even a cold scan may stop mid-page on deletion or archive publication.
      // Never join a stale prefix to a different generation. An incomplete
      // tool may even refer to an older ID; let the full pair sanitizer decide.
      this.replace(id)
      log.restart()
      return undefined
    }
    if (stable && safe && !open.size && points.length && bytes <= PER_SEGMENT) {
      this.replace(id, { lineage: version.lineage, visible, points, bytes })
    }
    if (cut && !sideOnly) {
      window.skipped = cut.visible
      window.totalBefore = cut.total
      window.unfinished = cut.unfinished
    }
    log.complete = true
    return messages
  }
}
