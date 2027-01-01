import { createHash, type Hash } from 'node:crypto'
import { isSummaryInventory, summaryRowJSON } from '../sessions/summary-read-model.ts'

import type { ProjectionTopic, ProjectionPayload } from './projection-wire.ts'
export { projectionKinds } from './projection-wire.ts'
export type { ProjectionKind, ProjectionTopic, ProjectionReader, ProjectionSnapshot, ProjectionDelta, ProjectionPayload } from './projection-wire.ts'
type Baseline = { revision: string; data: unknown }

function wireRevision(json: string): string {
  return createHash('sha256').update(json).digest('hex')
}
export function projectionRevision(data: unknown): string {
  return wireRevision(JSON.stringify(data))
}

type Inventory = { sessions: { sessionId: string }[] }
// Only branded, detached inventories qualify. A concurrent fan-out can hash
// once; no materialized snapshot string or references to older pulls survive.
const revisions = new WeakMap<Inventory, { revision: string; stride: number; checkpoints: Hash[] }>()

function inventoryRevision(data: Inventory, before?: Inventory): string {
  const known = revisions.get(data)
  if (known) return known.revision
  const rows = data.sessions
  const previous = before && revisions.get(before)
  let prefix = 0
  if (before && previous) {
    while (prefix < rows.length && rows[prefix] === before.sessions[prefix]) prefix++
    if (prefix === rows.length && prefix === before.sessions.length) {
      revisions.set(data, previous)
      return previous.revision
    }
  }
  // SHA-256 is sequential. Resume only at a proven identical prefix; hash
  // every subsequent byte in wire order, including separators. Bound native
  // hash states to 64 per retained inventory, even for very large Projects.
  const stride = Math.max(256, Math.ceil(rows.length / 64))
  const checkpoints = previous?.stride === stride ? previous.checkpoints.slice(0, Math.floor(prefix / stride)) : []
  const hash = checkpoints.at(-1)?.copy() ?? createHash('sha256').update('{"sessions":[')
  const chunk: string[] = []
  for (let i = checkpoints.length * stride; i < rows.length;) {
    if (i) hash.update(',')
    const end = Math.min(i + stride, rows.length)
    chunk.length = 0
    while (i < end) chunk.push(summaryRowJSON(rows[i++]!))
    hash.update(chunk.join(','))
    if (chunk.length === stride) checkpoints.push(hash.copy())
  }
  const revision = hash.update(']}').digest('hex')
  revisions.set(data, { revision, stride, checkpoints })
  return revision
}

/** Readers may mutate and return the same object on every call. Detach only
 * changed snapshots, from the exact wire bytes that determined the revision. */
export function projectionBaseline(data: unknown, previous?: Baseline): Baseline {
  if (isSummaryInventory(data)) {
    const revision = inventoryRevision(data, isSummaryInventory(previous?.data) ? previous.data : undefined)
    return previous?.revision === revision ? previous : { revision, data }
  }
  const json = JSON.stringify(data)
  const revision = wireRevision(json)
  return previous?.revision === revision ? previous : { revision, data: JSON.parse(json) }
}

export function projectionPayload(topic: ProjectionTopic, data: unknown, previous?: Baseline, revision = projectionRevision(data)): ProjectionPayload {
  const field = topic.kind === 'session-summary' ? 'sessions' : topic.kind === 'io-runs' ? 'runs' : undefined
  const key = topic.kind === 'session-summary' ? 'sessionId' : 'id'
  if (topic.kind === 'session-summary' && previous && isSummaryInventory(previous.data) && isSummaryInventory(data)) {
    // Catalog IDs are unique. Trim identical spans even across insertions or
    // deletions, then use the same keyed diff for any reorder in the middle.
    const before = previous.data.sessions, after = data.sessions
    let start = 0, left = before.length, right = after.length
    while (start < left && start < right && before[start] === after[start]) start++
    while (left > start && right > start && before[left - 1] === after[right - 1]) { left--; right-- }
    const remaining = new Map<string, { sessionId: string }>()
    for (let i = start; i < left; i++) remaining.set(before[i]!.sessionId, before[i]!)
    const upsert = []
    for (let i = start; i < right; i++) {
      const row = after[i]!
      const old = remaining.get(row.sessionId)
      remaining.delete(row.sessionId)
      if (!old || old !== row && summaryRowJSON(old) !== summaryRowJSON(row)) upsert.push(row)
    }
    return { event: 'delta', base: previous.revision, revision, upsert, removed: [...remaining.keys()] }
  }
  if (field && previous) {
    const rows = (value: unknown) => (value as Record<string, Array<Record<string, unknown>>>)[field]
    const before = new Map(rows(previous.data).map(row => [String(row[key]), row]))
    const after = new Map(rows(data).map(row => [String(row[key]), row]))
    return { event: 'delta', base: previous.revision, revision,
      upsert: [...after].filter(([id, row]) => !before.has(id) || JSON.stringify(before.get(id)) !== JSON.stringify(row)).map(([, row]) => row),
      removed: [...before.keys()].filter(id => !after.has(id)) }
  }
  return { event: 'snapshot', revision, data }
}
