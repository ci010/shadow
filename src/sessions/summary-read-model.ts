import { isDeepStrictEqual } from 'node:util'

// Only the inventory reader owns detached immutable rows. Arbitrary projection
// readers (including ones returning the same mutable array) must not opt in by shape.
const inventories = new WeakSet<object>()
const wireRows = new WeakMap<object, string>()
export function summaryInventory<T extends { sessionId: string }>(sessions: T[]) {
  const inventory = { sessions }
  inventories.add(inventory)
  return inventory
}
export function isSummaryInventory(data: unknown): data is { sessions: { sessionId: string }[] } {
  return !!data && typeof data === 'object' && inventories.has(data)
}
export function summaryRowJSON(row: object): string {
  let json = wireRows.get(row)
  if (json === undefined) wireRows.set(row, json = JSON.stringify(row))
  return json
}

function sameField(a: unknown, b: unknown) {
  return Object.is(a, b) || isDeepStrictEqual(a, b)
}

/** Only for the fixed allowlist in createSessionInventoryReader. That literal
 * defines the key order; its two conditional spreads only omit absent values.
 * Use direct property loads instead of enumerating both DTOs on each pull.
 * The field coverage test perturbs every key emitted by the reader. */
export function sameNavigationRow(a: Record<string, unknown>, b: Record<string, unknown>) {
  return a.sessionId === b.sessionId && a.topic === b.topic && a.title === b.title
    && a.lastActivityAt === b.lastActivityAt && a.lastUserMessageAt === b.lastUserMessageAt
    && a.executionStatus === b.executionStatus && a.waitingForCall === b.waitingForCall
    && a.completed === b.completed && a.focus === b.focus && a.description === b.description
    && a.hasCron === b.hasCron && a.hasBackgroundTasks === b.hasBackgroundTasks
    && a.folderId === b.folderId && a.mode === b.mode && a.agentType === b.agentType
    && Object.is(a.subRevision, b.subRevision) && Object.is(a.promptRevision, b.promptRevision)
    && a.sessionKind === b.sessionKind && a.createdBySessionId === b.createdBySessionId
    && a.teamParentSessionId === b.teamParentSessionId && a.parentSessionId === b.parentSessionId
    && a.parentToolCallId === b.parentToolCallId && a.contextParentSessionId === b.contextParentSessionId
    && a.attentionEligible === b.attentionEligible && a.readThrough === b.readThrough
    && sameField(a.channelSource, b.channelSource) && sameField(a.touchedFolderIds, b.touchedFolderIds)
    && sameField(a.automation, b.automation) && sameField(a.automationReplyTo, b.automationReplyTo)
    && sameField(a.discordChannel, b.discordChannel) && sameField(a.finalReplyTimes, b.finalReplyTimes)
    && sameField(a.inferenceOverrides, b.inferenceOverrides) && sameField(a.inferenceDefaults, b.inferenceDefaults)
    && sameField(a.executionInference, b.executionInference)
}

/** Pull-validated navigation dependencies, never full execution states. Comparing
 * detached inputs catches in-place writes and live dependencies without relying
 * on events, TTLs, or every writer remembering to increment a revision. */
export class SummaryRowCache<T> {
  private rows = new Map<string, { id: string; fingerprint: unknown; value: T; bytes: number; listed: boolean }>()
  private bytes = 0
  constructor(private maxBytes = 16 * 1024 * 1024) {}
  getShared(id: string, candidate: T, same: (before: T, after: T) => boolean): T | undefined {
    const row = this.rows.get(id)
    // Never match a fallback title solely on the rendered DTO.
    return row && row.fingerprint === row.value && same(row.value, candidate) ? row.value : undefined
  }
  get(id: string, fingerprint: unknown): T | undefined {
    const row = this.rows.get(id)
    if (!row) return undefined
    // Generic callers do not promise the reader's fixed DTO layout. Compare
    // key order and optional omissions rather than applying sameNavigationRow.
    if (row.fingerprint === row.value && row.value && typeof row.value === 'object' && 'sessionId' in row.value
      && fingerprint && typeof fingerprint === 'object' && 'sessionId' in fingerprint) {
      const before = row.value as Record<string, unknown>
      const after = fingerprint as Record<string, unknown>
      const keys = Object.keys(before), next = Object.keys(after)
      if (keys.length !== next.length) return undefined
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        if (key !== next[i]) return undefined
        const a = before[key], b = after[key]
        if (!Object.is(a, b) && !isDeepStrictEqual(a, b)) return undefined
      }
      return row.value
    }
    return isDeepStrictEqual(row.fingerprint, fingerprint) ? row.value : undefined
  }
  set(id: string, fingerprint: unknown, value: T): void {
    this.delete(id)
    // Named summaries are already detached. The DTO itself is the complete
    // navigation fingerprint: retain and account for just one immutable copy.
    const shared = fingerprint === value
    const json = JSON.stringify(value)
    if (value && typeof value === 'object') wireRows.set(value, json)
    const bytes = (shared ? 0 : Buffer.byteLength(JSON.stringify(fingerprint))) + Buffer.byteLength(json)
    if (bytes > this.maxBytes) return
    this.rows.set(id, { id, fingerprint: shared ? value : structuredClone(fingerprint), value, bytes, listed: false })
    this.bytes += bytes
    while (this.bytes > this.maxBytes) this.delete(this.rows.keys().next().value!)
  }
  retain(ids: { has(id: string): boolean }): void {
    for (const id of this.rows.keys()) if (!ids.has(id)) this.delete(id)
  }
  /** Mark and sweep synchronously in the existing index. No per-pull map of
   * all execution states, and no live state references held by this cache. */
  retainListed(states: readonly { sessionId: string }[]): void {
    if (!this.rows.size) return
    for (const state of states) {
      const row = this.rows.get(state.sessionId)
      if (row) row.listed = true
    }
    for (const row of this.rows.values()) {
      if (row.listed) row.listed = false
      else this.delete(row.id)
    }
  }
  private delete(id: string): void {
    const row = this.rows.get(id)
    if (row) this.bytes -= row.bytes
    this.rows.delete(id)
  }
}
