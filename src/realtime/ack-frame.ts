import type { RealtimeTopic } from './protocol.ts'
import type { RealtimeSubscriptionAck } from './subscription.ts'

type SnapshotKind = 'conversation' | 'projection'

/** Encode each body once. Never build a giant aggregate string just to discard
 * it. Shed the largest savings first, keeping topic order and all membership
 * metadata. The caller must discard any baseline that didn't reach the wire. */
export function subscriptionFrame(ack: RealtimeSubscriptionAck, limit: number,
  fallback: (kind: SnapshotKind, topic: RealtimeTopic) => void): string {
  const { conversations, projections, ...metadata } = ack
  const header = JSON.stringify(metadata)
  if (!conversations && !projections) return header

  // Count the closing brace now; each optional array contributes its own
  // field delimiter, brackets and commas. Retain at most one extra body.
  let bytes = Buffer.byteLength(header)
  const parts = [header.slice(0, -1)]
  const candidates: Array<{ index: number; savings: number; replacement: string; kind: SnapshotKind; topic: RealtimeTopic }> = []
  function append(kind: SnapshotKind, entries: NonNullable<RealtimeSubscriptionAck['conversations'] | RealtimeSubscriptionAck['projections']>) {
    const prefix = `,"${kind}s":[`
    parts.push(prefix)
    bytes += prefix.length + 1 + Math.max(0, entries.length - 1)
    for (const [i, entry] of entries.entries()) {
      if (i) parts.push(',')
      const text = JSON.stringify(entry)
      const size = Buffer.byteLength(text)
      const index = parts.push(text) - 1
      bytes += size
      if (('data' in entry && entry.data !== undefined) || ('snapshot' in entry && entry.snapshot !== undefined)) {
        const error = kind === 'conversation' ? 'conversation_too_large' : 'projection_unavailable'
        const replacement = JSON.stringify({ topic: entry.topic, error })
        const savings = size - Buffer.byteLength(replacement)
        if (savings > 0) candidates.push({ index, savings, replacement, kind, topic: entry.topic })
      }
      while (bytes > limit && candidates.length) {
        const largest = candidates.reduce((a, b) => a.savings >= b.savings ? a : b)
        candidates.splice(candidates.indexOf(largest), 1)
        parts[largest.index] = largest.replacement
        bytes -= largest.savings
        fallback(largest.kind, largest.topic)
      }
    }
    parts.push(']')
  }
  if (conversations) append('conversation', conversations)
  if (projections) append('projection', projections)
  parts.push('}')
  return parts.join('')
}
