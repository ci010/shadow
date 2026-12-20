/** Conservative ordinary GROUP/C2C passive replies; not the C2C streaming API. */
const WINDOW_MS = 5 * 60_000
const MAX_SOURCES = 500
// Keep a separate bounded provenance cache for long turns; never extend passive validity.
const LATE_RESULT_MS = 60 * 60_000
const MAX_GATEWAY_LEAD_MS = 10_000

export type QQFailureKind = 'expired' | 'quota' | 'duplicate' | 'invalid_source' | 'rate' | 'permission' | 'unknown'

const ERROR_KINDS: Readonly<Record<number, QQFailureKind>> = {
  304103: 'expired', 40034005: 'expired', 40034128: 'quota',
  40054005: 'duplicate', 40034024: 'invalid_source',
  40034100: 'rate', 40034105: 'permission',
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
  const raw = data && typeof data === 'object' && 'code' in data ? data.code : undefined
  const code = typeof raw === 'number' ? raw
    : typeof raw === 'string' && /^\d{1,8}$/.test(raw) ? Number(raw) : undefined
  const kind = code === undefined ? undefined : ERROR_KINDS[code]
  return new QQDeliveryError(kind ?? 'unknown', kind ? 'rejected' : 'unknown', response.status, kind ? code : undefined)
}

interface Source {
  deadline: number
  limit: number
  used: number
  accepted: boolean
  ready: Promise<void>
  settle: () => void
  tail: Promise<unknown>
  blocked: boolean
}

export class QQPassiveReplies {
  private sources = new Map<string, Source>()
  private expired = new Map<string, Source>()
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
    this.expired.clear()
    this.sources.clear()
    this.epoch = Date.now()
  }

  private key(chatId: string, id: string): string { return JSON.stringify([chatId, id]) }

  /**
   * Register only a gateway-observed source, then gate delivery on admission.
   * Old/missing timestamps cannot reconstruct a fresh allowance after restart.
   */
  async admit<T>(chatId: string, id: string, timestamp: unknown, admit: () => Promise<T>): Promise<T | undefined> {
    const now = Date.now()
    const received = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
    const key = this.key(chatId, id)
    this.prune(now)
    if (this.lookup(key)) return undefined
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
      settle: () => settle(), tail: Promise.resolve(), blocked: false,
    }
    this.sources.set(key, source)
    try {
      const result = await admit()
      source.accepted = true
      return result
    } finally {
      // A rejected source stays unaccepted until it expires; replay cannot admit it.
      source.settle()
    }
  }

  async send<T>(chatId: string, id: string | undefined, count: number,
    operation: (next: () => number) => Promise<T>, lateResult?: () => Promise<T>): Promise<T> {
    const key = this.key(chatId, id ?? '')
    const source = id ? this.lookup(key) : undefined
    if (!source) throw new QQDeliveryError('invalid_source', 'rejected')
    await source.ready
    const check = (required: number) => {
      if (this.lookup(key) !== source || !source.accepted) throw new QQDeliveryError('invalid_source', 'rejected')
      if (this.expired.has(key) || Date.now() >= source.deadline) throw new QQDeliveryError('expired', 'rejected')
      if (source.blocked) throw new QQDeliveryError('unknown', 'unknown')
      if (source.used + required > source.limit) throw new QQDeliveryError('quota', 'rejected')
    }
    const task = source.tail.then(async () => {
      // Select the route once, under the same lock as msg_seq. No retry after
      // any passive reservation, ambiguous network result or platform refusal.
      const now = Date.now()
      if (lateResult && count === 1 && chatId.startsWith('c2c:') && this.lookup(key) === source
        && source.accepted && !source.blocked && source.used === 0
        && now >= source.deadline && now < source.deadline + LATE_RESULT_MS) {
        source.blocked = true
        return lateResult()
      }
      check(count)
      try {
        return await operation(() => {
          check(1)
          // Reserve before I/O. Even a rejected/unknown request is never refunded.
          return ++source.used
        })
      } catch (error) {
        // Unknown delivery or platform rejection is not an invitation to retry.
        if (error instanceof QQDeliveryError) source.blocked = true
        throw error
      }
    })
    source.tail = task.catch(() => {})
    return task
  }
}
