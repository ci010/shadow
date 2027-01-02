import { SpanStatusCode, type Span } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-node'
import { getTracer } from './tracing.ts'

/** Only a root session grep opts in. Count direct reads without retaining IDs,
 * query text, individual durations, or a reference to the result set. */
export class HistorySearch {
  private static readonly active = new WeakMap<Span, HistorySearch>()
  static forParent(parent: Span) { return this.active.get(parent) }

  private reads = 0
  private failures = 0
  private slow = 0
  private maxMs = 0
  private totalMs = 0
  private closed = false

  static run<T>(search: () => Promise<T>): Promise<T> {
    return getTracer().startActiveSpan('session.search', async span => {
      if (!span.isRecording()) { span.end(); return search() }
      const batch = new HistorySearch()
      this.active.set(span, batch)
      try { return await search() }
      catch (error) {
        // Invalid regex errors can include the query itself.
        span.setStatus({ code: SpanStatusCode.ERROR })
        throw error
      } finally {
        this.active.delete(span)
        batch.closed = true
        span.setAttributes({
          'history.reads': batch.reads, 'history.failed': batch.failures, 'history.slow': batch.slow,
          'history.max_ms': batch.maxMs, 'history.total_ms': batch.totalMs,
        })
        span.end()
      }
    })
  }

  /** Slow, failed, annotated and late reads retain their own trace rows. */
  summarize(span: ReadableSpan): boolean {
    if (this.closed) return false
    const ms = span.duration[0] * 1000 + span.duration[1] / 1e6
    this.reads++
    this.maxMs = Math.max(this.maxMs, ms)
    this.totalMs += ms
    if (ms >= 50) this.slow++
    if (span.status.code === SpanStatusCode.ERROR) this.failures++
    return ms < 50 && span.status.code !== SpanStatusCode.ERROR && !span.events.length
  }
}
