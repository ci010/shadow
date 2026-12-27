import { RingSet } from '../utils/ring-set.ts'

// Ordinary GROUP/C2C passive replies; not the C2C streaming API.
// Both v2 /messages endpoints document a 60-minute msg_id lifetime.
const WINDOW_MS = 60 * 60_000
const MEDIA_MARGIN_MS = 30_000
const MAX_SOURCES = 500
// Retain IDs, not promises, for completed or silent turns. Keep the same
// deduplication throughput as 500 sources per five minutes over the new hour.
const MAX_RETIRED = 6_000
// Keep a separate bounded provenance cache for long turns; never extend passive validity.
const LATE_RESULT_MS = 60 * 60_000
const MAX_GATEWAY_LEAD_MS = 10_000

export type QQFailureKind = 'expired' | 'quota' | 'duplicate' | 'invalid_source' | 'rate' | 'permission' | 'attachment' | 'unknown'

const ERROR_KINDS: Readonly<Record<number, QQFailureKind>> = {
  304103: 'expired', 40034005: 'expired', 40034128: 'quota',
  40054005: 'duplicate', 40034024: 'invalid_source',
  40034100: 'rate', 40034145: 'rate', 40034146: 'rate',
  40034105: 'permission', 40054013: 'permission',
}

export class QQDeliveryError extends Error {
  constructor(
    readonly kind: QQFailureKind,
    readonly outcome: 'rejected' | 'unknown',
    readonly status?: number,
    readonly code?: number,
  ) {
    super(`QQ delivery failed: ${kind} (${outcome})${status === undefined ? '' : ` status=${status}`}${code === undefined ? '' : ` code=${code}`}`)
    this.name = 'QQDeliveryError'
  }
}

/** Never retain response text, arbitrary error strings, URLs or trace headers. */
export async function qqResponseError(response: Response): Promise<QQDeliveryError> {
  const data: unknown = await response.json().catch(() => undefined)
  return qqBodyError(response.status, data)
}

/** Both the documented err_code and legacy code occur on the wire. Never
 * reinterpret an ambiguous transport result or conflicting receipt as refusal. */
export function qqBodyError(status: number, data: unknown): QQDeliveryError {
  const unknown = new QQDeliveryError('unknown', 'unknown', status)
  if (status === 429) return new QQDeliveryError('rate', 'rejected', status)
  if (status >= 500 || status === 408 || !data || typeof data !== 'object' || 'id' in data) return unknown
  const raw = 'err_code' in data ? data.err_code : 'code' in data ? data.code : undefined
  if ('code' in data && data.code !== raw) return unknown
  const code = typeof raw === 'number' ? raw
    : typeof raw === 'string' && /^\d{1,8}$/.test(raw) ? Number(raw) : undefined
  const kind = code === undefined ? undefined : ERROR_KINDS[code]
  return kind ? new QQDeliveryError(kind, 'rejected', status, code) : unknown
}

// Only wrap the final /messages POST. Uploads, token requests and earlier
// accepted messages are never replayed when switching to an active push.
export type QQPostPart = (post: (seq?: number) => Promise<string>, media: boolean) => Promise<string>

interface Source {
  deadline: number
  limit: number
  used: number
  accepted: boolean
  ready: Promise<void>
  settle: () => void
  tail: Promise<unknown>
}

export class QQPassiveReplies {
  private sources = new Map<string, Source>()
  private expired = new Map<string, Source>()
  private retired = new RingSet<string>(MAX_RETIRED)
  private epoch = Date.now()

  private lookup(key: string) { return this.sources.get(key) ?? this.expired.get(key) }

  private prune(now: number): void {
    for (const [key, source] of this.sources) {
      if (source.deadline > now) continue
      this.sources.delete(key)
      this.expired.set(key, source)
    }
    for (const [key, source] of this.expired) {
      if (source.deadline + LATE_RESULT_MS <= now || this.expired.size > MAX_SOURCES) {
        source.settle()
        this.expired.delete(key)
      }
    }
  }

  clear(): void {
    for (const source of this.sources.values()) source.settle()
    for (const source of this.expired.values()) source.settle()
    this.retired = new RingSet<string>(MAX_RETIRED)
    this.expired.clear()
    this.sources.clear()
    this.epoch = Date.now()
  }

  private key(chatId: string, id: string): string { return JSON.stringify([chatId, id]) }

  private retire(key: string, source: Source): void {
    if (this.lookup(key) !== source) return
    this.sources.delete(key)
    this.expired.delete(key)
    this.retired.add(key)
  }

  /**
   * Register only a gateway-observed source, then gate delivery on admission.
   * Old/missing timestamps cannot reconstruct a fresh allowance after restart.
   */
  async admit<T>(chatId: string, id: string, timestamp: unknown, admit: () => Promise<T>, silent = false): Promise<T | undefined> {
    const now = Date.now()
    const received = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
    const key = this.key(chatId, id)
    this.prune(now)
    if (this.lookup(key) || this.retired.has(key)) return undefined
    if (silent) {
      this.retired.add(key)
      return admit()
    }
    // Ingress still works when tracking cannot safely establish a reply window.
    const reason = !Number.isFinite(received) ? 'timestamp_invalid'
      : received < this.epoch ? 'before_start'
      : received > now + MAX_GATEWAY_LEAD_MS ? 'clock_lead'
      : received + WINDOW_MS <= now ? 'already_expired'
      : this.sources.size >= MAX_SOURCES ? 'capacity' : undefined
    if (reason) {
      console.warn(`[qq] Passive reply unavailable: ${reason}`)
      return admit()
    }
    // A small gateway clock lead must neither drop the reply nor grant extra time.
    const deadline = Math.min(received, now) + WINDOW_MS
    let settle!: () => void
    const source: Source = {
      deadline, limit: chatId.startsWith('group:') ? 5 : 4,
      used: 0, accepted: false, ready: new Promise(resolve => { settle = resolve }),
      settle: () => settle(), tail: Promise.resolve(),
    }
    this.sources.set(key, source)
    try {
      const result = await admit()
      source.accepted = true
      return result
    } finally {
      if (!source.accepted) this.retire(key, source)
      source.settle()
    }
  }

  async send<T>(chatId: string, id: string, count: number,
    operation: (sendPart: QQPostPart) => Promise<T>, assertFinal?: () => void): Promise<T> {
    const key = this.key(chatId, id)
    const source = this.lookup(key)
    if (!id || !source) throw new QQDeliveryError('invalid_source', 'rejected')
    await source.ready
    const task = source.tail.then(async () => {
      let active = false
      const validate = () => {
        if (this.lookup(key) !== source || !source.accepted) throw new QQDeliveryError('invalid_source', 'rejected')
        assertFinal?.()
        const remaining = source.deadline - Date.now()
        if (remaining <= -LATE_RESULT_MS || (!assertFinal && (remaining <= 0 || this.expired.has(key)))) {
          throw new QQDeliveryError('expired', 'rejected')
        }
        return remaining
      }
      validate()
      if (!assertFinal && source.used + count > source.limit) throw new QQDeliveryError('quota', 'rejected')
      // Serialize the entire batch, including uploads. A final answer consumes
      // one opportunity even if delivery is partial, rejected or uncertain.
      try {
        return await operation(async (post, media) => {
          const remaining = validate()
          if (assertFinal && (this.expired.has(key) || remaining <= (media ? MEDIA_MARGIN_MS : 0)
            || source.used >= source.limit)) active = true
          if (!active) {
            if (source.used >= source.limit) throw new QQDeliveryError('quota', 'rejected')
            try {
              // Reserve before I/O; a rejected sequence is never refunded.
              return await post(++source.used)
            } catch (error) {
              if (!assertFinal || !(error instanceof QQDeliveryError) || error.outcome !== 'rejected'
                || (error.kind !== 'expired' && error.kind !== 'quota')) throw error
              validate()
              active = true
            }
          }
          return post()
        })
      } catch (error) {
        if (error instanceof QQDeliveryError) this.retire(key, source)
        throw error
      } finally {
        if (assertFinal) this.retire(key, source)
      }
    })
    source.tail = task.catch(() => {})
    return task
  }
}
