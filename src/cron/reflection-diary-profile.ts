export const BASE_BATCHES = 8
export const HARD_BATCHES = 10
export const STALE_MS = 24 * 60 * 60 * 1000

export interface DiaryProfile {
  finishedAt: string
  outcome: 'completed' | 'failed' | 'cancelled'
  recovery: 'none' | 'retry' | 'committed'
  segmentsTotal: number | null
  segmentsVisited: number
  probeSegments: number
  probeStop: 'not-started' | 'end' | 'cursor-limit' | 'prefix-limit' | 'segment-limit' | 'explicit-budget' | 'stale-unconfirmed' | 'hard-limit' | 'interrupted'
  pendingLowerBound: boolean
  pendingMessages: number
  pendingSegments: number
  oldestPendingAgeMs: number | null
  processingLagMs: number | null
  notesWritten: number
  emptySubmissions: number
  profileChanges: number
  profileChangesLowerBound: boolean
  batchesCompleted: number
  baseLimitHit: boolean
  extraBatches: number
  hardLimitHit: boolean
}

export function admissionTime(at: string) {
  const time = Date.parse(at)
  return Number.isFinite(time) && new Date(time).toISOString() === at ? time : NaN
}

type Sample = { sessionId: string; id: string; at: string }
const key = (msg: Sample) => JSON.stringify([msg.sessionId, msg.id])

/** Run-local only. Keep unsaved observations (including bounded lookahead),
 * not full rows. A duplicate processed via another segment clears the sample. */
export class DiaryMetrics {
  private pending = new Map<string, { segment: number; at: number }>()
  private lag: number | null = null
  recovery: DiaryProfile['recovery'] = 'none'
  segmentsTotal: number | null = null
  segmentsVisited = 0
  probeSegments = 0
  probeStop: DiaryProfile['probeStop'] = 'not-started'
  truncated = false
  notesWritten = 0
  emptySubmissions = 0
  profileChanges = 0
  profileChangesLowerBound = false
  batchesCompleted = 0

  observe(msg: Sample) {
    this.pending.set(key(msg), { segment: this.segmentsVisited, at: admissionTime(msg.at) })
  }

  saved(messages: Sample[], notes: number) {
    this.notesWritten += notes
    if (!notes) this.emptySubmissions++
    const now = Date.now()
    for (const message of messages) {
      this.pending.delete(key(message))
      const at = admissionTime(message.at)
      if (at <= now) this.lag = Math.max(this.lag ?? 0, now - at)
    }
  }

  snapshot(outcome: DiaryProfile['outcome']): DiaryProfile {
    const now = Date.now()
    const segments = new Set<number>()
    let age: number | null = null
    for (const sample of this.pending.values()) {
      segments.add(sample.segment)
      if (sample.at <= now) age = Math.max(age ?? 0, now - sample.at)
    }
    return {
      finishedAt: new Date(now).toISOString(), outcome, recovery: this.recovery,
      segmentsTotal: this.segmentsTotal, segmentsVisited: this.segmentsVisited,
      probeSegments: this.probeSegments,
      probeStop: outcome !== 'completed' && this.batchesCompleted >= BASE_BATCHES ? 'interrupted' : this.probeStop,
      pendingLowerBound: outcome !== 'completed' || this.recovery !== 'none' || this.truncated || this.segmentsVisited !== this.segmentsTotal,
      pendingMessages: this.pending.size, pendingSegments: segments.size,
      oldestPendingAgeMs: age, processingLagMs: this.lag,
      notesWritten: this.notesWritten, emptySubmissions: this.emptySubmissions,
      profileChanges: this.profileChanges, profileChangesLowerBound: this.profileChangesLowerBound,
      batchesCompleted: this.batchesCompleted, baseLimitHit: this.batchesCompleted >= BASE_BATCHES,
      extraBatches: Math.max(0, this.batchesCompleted - BASE_BATCHES), hardLimitHit: this.batchesCompleted >= HARD_BATCHES,
    }
  }
}
