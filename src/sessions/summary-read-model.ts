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

/** Pull-validated navigation dependencies, never full execution states. Comparing
 * detached inputs catches in-place writes and live dependencies without relying
 * on events, TTLs, or every writer remembering to increment a revision. */
export class SummaryRowCache<T> {
  private rows = new Map<string, { fingerprint: unknown; value: T; bytes: number }>()
  private bytes = 0
  constructor(private maxBytes = 16 * 1024 * 1024) {}
  get(id: string, fingerprint: unknown): T | undefined {
    const row = this.rows.get(id)
    if (!row) return undefined
    // Named inventory DTOs are flat records with mostly scalar fields. Validate
    // the exact key sequence (including optional omissions), descending only
    // into changed references such as mutable defaults and reply arrays.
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
    this.rows.set(id, { fingerprint: shared ? value : structuredClone(fingerprint), value, bytes })
    this.bytes += bytes
    while (this.bytes > this.maxBytes) this.delete(this.rows.keys().next().value!)
  }
  retain(ids: { has(id: string): boolean }): void {
    for (const id of this.rows.keys()) if (!ids.has(id)) this.delete(id)
  }
  private delete(id: string): void {
    const row = this.rows.get(id)
    if (row) this.bytes -= row.bytes
    this.rows.delete(id)
  }
}
