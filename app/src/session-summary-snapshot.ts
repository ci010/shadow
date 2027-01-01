import { isRecord, parseSessionGraph, sessionNavigationParent } from './folders-sidebar.ts'
import { i18n } from './i18n.ts'
import { createConditionalProjectJson } from './projects.ts'

function rankTime(value: unknown) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) ? time : 0
}
function compare(time: number, id: string, otherTime: number, otherId: string) {
  return otherTime - time || (id < otherId ? -1 : id > otherId ? 1 : 0)
}

/** Navigation inventory has logical lineage and bounded inference settings, not
 * physical segment nodes or the arbitrary persisted session configuration. */
export function parseSessionSummary(value: unknown, projectId?: string) {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw new Error('Invalid session summary')
  const ranked = value.sessions.map(row => {
    if (!isRecord(row) || (row.contextParentSessionId !== undefined
      && (typeof row.contextParentSessionId !== 'string' || !row.contextParentSessionId))) throw new Error('Invalid session summary')
    const item: Record<string, unknown> = { ...row, projectId: row.projectId === undefined ? projectId : row.projectId, config: row.inferenceOverrides }
    return { item, time: rankTime(row.lastActivityAt), id: String(row.sessionId) }
  })
  // Sort before tree projection: roots, siblings and malformed-cycle fallback
  // all have the same client-owned ordering, independent of full/delta wire order.
  ranked.sort((a, b) => compare(a.time, a.id, b.time, b.id))
  const rows = ranked.map(entry => entry.item)
  const sessions = parseSessionGraph({ sessions: rows, nodes: [] }, projectId)
  const parents = new Map(rows.map(row => [row.sessionId, row.contextParentSessionId]))
  return sessions.map(session => ({ ...session,
    contextParentSessionId: parents.get(session.sessionId) as string | undefined,
  }))
}

type Summary = ReturnType<typeof parseSessionSummary>
type Baseline = {
  sessions: Record<string, unknown>[]; parsed: Summary; locale: string
  positions: ReadonlyMap<string, number>; cyclic: boolean
}

/** Flattening visits each subtree contiguously, in rank order among siblings.
 * A single replacement with the same navigation edge can only move that block.
 * Cycles instead choose their break point by rank and require a full flatten. */
function replaceInTree(previous: Baseline, replacement: Summary[number]): Summary | undefined {
  const rows = previous.parsed
  const index = rows.findIndex(row => row.sessionId === replacement.sessionId)
  const old = rows[index]
  if (!old || sessionNavigationParent(old) !== sessionNavigationParent(replacement)) return
  const depth = old.depth
  const time = rankTime(replacement.lastActivityAt)
  const result = rows.slice()
  result[index] = { ...replacement, depth }
  if (time === rankTime(old.lastActivityAt)) return result
  if (previous.cyclic) return

  // Find the insertion boundary within this parent's children (or all roots).
  let start = index
  if (depth === 0) start = 0
  else while (start && rows[start - 1]!.depth >= depth) start--
  let end = index + 1
  while (end < rows.length && rows[end]!.depth > depth) end++
  let target = start
  while (target < rows.length) {
    if (target === index) { target = end; continue }
    const other = rows[target]!
    if (other.depth < depth || (other.depth === depth
      && compare(time, replacement.sessionId, rankTime(other.lastActivityAt), other.sessionId) < 0)) break
    target++
  }
  if (target === end) return result
  const size = end - index
  if (target < index) result.copyWithin(target + size, target, index)
  else { result.copyWithin(index, end, target); target -= size }
  result[target] = { ...replacement, depth }
  for (let i = 1; i < size; i++) result[target + i] = rows[index + i]!
  return result
}

export function createSessionSummaryLoader(base: string, projectId: string, request: typeof fetch = fetch, scope: 'full' | 'navigation' = 'full') {
  // Both transports supply their own exact base, including concurrent HTTP
  // reads. Never select a baseline by revision alone or by last publication.
  const validated = new WeakMap<object, Baseline>()
  const prepared = new WeakMap<object, Baseline>()
  function parse(value: unknown): Baseline {
    if (!isRecord(value) || !Array.isArray(value.sessions)) throw new Error('Invalid session summary')
    const ready = prepared.get(value)
    if (ready) return ready
    const parsed = parseSessionSummary(value, projectId)
    const sessions = value.sessions as Record<string, unknown>[]
    const positions = new Map<string, number>()
    sessions.forEach((row, index) => positions.set(row.sessionId as string, index))
    const cyclic = parsed.some(row => row.depth === 0 && positions.has(sessionNavigationParent(row) ?? ''))
    const baseline = { sessions, parsed, positions, cyclic, locale: i18n.global.locale.value }
    validated.set(sessions, baseline)
    return baseline
  }
  function replaceRow(wire: Record<string, unknown>, row: Record<string, unknown>) {
    const previous = Array.isArray(wire.sessions) && validated.get(wire.sessions)
    if (!previous || typeof row.sessionId !== 'string' || previous.locale !== i18n.global.locale.value) return
    const index = previous.positions.get(row.sessionId)
    if (index === undefined) return
    // Full row validation, including Project and channel scope. Never spread
    // the old DTO into this one: absent optional fields must disappear.
    const replacement = parseSessionSummary({ sessions: [row] }, projectId)[0]!
    const parsed = replaceInTree(previous, replacement)
    if (!parsed) return
    const sessions = previous.sessions.slice()
    sessions[index] = row
    const next = { ...previous, sessions, parsed }
    const candidate = { sessions }
    validated.set(sessions, next)
    prepared.set(candidate, next)
    return candidate
  }
  const reader = createConditionalProjectJson(base, scope === 'navigation' ? '/api/sessions/summary?scope=navigation' : '/api/sessions/summary', parse, request, {
    headers: { 'Accept': 'application/vnd.shadow.session-summary-delta+json' },
    decode(value, previous, etag) {
      if (!isRecord(value) || value.delta === undefined) return value
      const validIds = (ids: unknown): ids is string[] => Array.isArray(ids)
        && ids.every(id => typeof id === 'string' && id.trim().length > 0)
        && new Set(ids).size === ids.length
      if (value.delta !== 1 || !previous || value.base !== etag || !Array.isArray(value.upsert)
        || !validIds(value.removed) || Object.hasOwn(value, 'order')) throw new Error('Invalid session summary delta')
      if (value.upsert.length === 1 && !value.removed.length && isRecord(value.upsert[0])) {
        const candidate = replaceRow(previous, value.upsert[0])
        if (candidate) return candidate
      }
      const rows = new Map(previous.sessions.map(row => [row.sessionId, row]))
      const removed = new Set(value.removed)
      for (const id of removed) {
        if (!rows.delete(id)) throw new Error('Invalid session summary delta')
      }
      const seen = new Set<string>()
      for (const row of value.upsert) {
        if (!isRecord(row) || typeof row.sessionId !== 'string' || !row.sessionId.trim()
          || seen.has(row.sessionId) || removed.has(row.sessionId)) throw new Error('Invalid session summary delta')
        seen.add(row.sessionId)
        rows.set(row.sessionId, row)
      }
      return { sessions: [...rows.values()] }
    },
  })
  return { clear: reader.clear, replaceRow, parse: (value: unknown) => parse(value).parsed, async load(signal: AbortSignal) {
    return (await reader.load(signal)).parsed
  } }
}
