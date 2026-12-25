import { performance } from 'node:perf_hooks'
import { applyRecovery, readRecoverySource } from './recovery.ts'
import type { SessionState, SessionStore } from './session-store.ts'

// Bound both open descriptors and retained tails (each capped by the store).
const batchSize = 4

export async function recoverStartupSessions(
  store: SessionStore, states: SessionState[], available: (state: SessionState) => boolean,
): Promise<void> {
  const start = performance.now()
  const loop = performance.eventLoopUtilization()
  let last = start, maxLoopDelayMs = 0
  const sample = () => {
    const now = performance.now()
    maxLoopDelayMs = Math.max(maxLoopDelayMs, now - last - 10)
    last = now
  }
  const timer = setInterval(sample, 10).unref()
  let tailHits = 0, tailRows = 0, maxTailMs = 0, batchReadMs = 0
  const stats = { tailReads: 0, fullReads: 0, fullRows: 0, writes: 0, writeMs: 0 }
  let completed = false
  try {
    const candidates = states.filter(s => s.mode === 'session' && (s.executionStatus !== 'completed' || s.recovery !== undefined))
    for (let i = 0; i < candidates.length; i += batchSize) {
      const batchStart = performance.now()
      // Drain outstanding reads even on failure. Surface errors only at their
      // original position, after earlier fallbacks and writes have succeeded.
      const results = await Promise.allSettled(candidates.slice(i, i + batchSize).map(async state => {
        if (!available(state)) return
        const before = performance.now()
        try {
          const source = await readRecoverySource(store, state, stats)
          if (source?.tail) {
            tailHits++
            tailRows += source.tail.rows.length
          }
          return source
        } finally { maxTailMs = Math.max(maxTailMs, performance.now() - before) }
      }))
      batchReadMs += performance.now() - batchStart
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
        const source = result.value
        if (source && available(source.state) && source.current()) await applyRecovery(store, source, stats)
      }
    }
    completed = true
  } finally {
    clearInterval(timer)
    sample() // Include synchronous stalls even if the timer never got a turn.
    const duration = last - start
    if (duration >= 200) console.info('[session-recovery] ' + JSON.stringify({
      completed, durationMs: Math.round(duration), maxLoopDelayMs: Math.round(maxLoopDelayMs),
      loopActiveMs: Math.round(performance.eventLoopUtilization(loop).active),
      tailReads: stats.tailReads, tailHits, tailRows, maxTailMs: Math.round(maxTailMs), batchReadMs: Math.round(batchReadMs),
      fullReads: stats.fullReads, fullRows: stats.fullRows, writes: stats.writes, writeMs: Math.round(stats.writeMs),
    }))
  }
}
