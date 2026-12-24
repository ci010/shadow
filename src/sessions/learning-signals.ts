import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { RecallOrigin } from './recall-origin.ts'

export type SignalKind = 'wikiHint' | 'skillHint' | 'logBrief' | 'logRead'
export type MemoryWrite = 'created' | 'updated' | 'unchanged'
const DAY = 86_400_000
const date = (at: number) => new Date(at).toISOString().slice(0, 10)
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** Supplemental Project-local diagnostics, independent of authoritative receipts.
 * No prompt text, session identifiers, or user-visible names in the new tables.
 * Missing before upgrade (or after stats rebuild); never replay source sessions. */
export class LearningSignals {
  private day = ''
  private seen = new Set<string>()
  private gaps = new Set<string>()
  readonly since: number
  constructor(private db: DatabaseSync, private now = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS learning_signal_start (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS learning_signal_day (day TEXT, kind TEXT, target TEXT, PRIMARY KEY(day,kind,target)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS learning_signal_target ON learning_signal_day(kind,target,day);
      CREATE TABLE IF NOT EXISTS learning_memory_write (receipt TEXT PRIMARY KEY, day TEXT, operation TEXT) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS memory_recall_target ON memory_recall_v2(entry,source,day);`)
    db.prepare('INSERT OR IGNORE INTO learning_signal_start VALUES(1,?)').run(now())
    this.since = Number(db.prepare('SELECT at FROM learning_signal_start WHERE id=1').get()!.at)
    db.exec('CREATE TABLE IF NOT EXISTS learning_signal_gap_day (day TEXT PRIMARY KEY) WITHOUT ROWID')
    for (const row of db.prepare('SELECT day FROM learning_signal_gap_day').all()) this.gaps.add(String(row.day))
  }
  // Only intersecting UTC dates matter. A later failure cannot invalidate a
  // completed follow-up window or erase a previous failure inside it.
  incomplete(fromDay: string, untilDay: string) {
    for (const gap of this.gaps) if (gap >= fromDay && gap < untilDay) return true
    return false
  }
  failed() {
    const day = date(this.now())
    this.gaps.add(day)
    try {
      this.db.prepare('INSERT OR IGNORE INTO learning_signal_gap_day VALUES(?)').run(day)
    } catch { /* Keep the in-process gap even if persistence fails. */ }
  }
  private today() {
    const now = this.now(), day = date(now)
    if (this.day !== day) {
      const cutoff = date(now - 65 * DAY)
      this.db.prepare('DELETE FROM learning_signal_day WHERE day<?').run(cutoff)
      this.db.prepare('DELETE FROM learning_memory_write WHERE day<?').run(cutoff)
      this.db.prepare('DELETE FROM learning_signal_gap_day WHERE day<?').run(cutoff)
      for (const gap of this.gaps) if (gap < cutoff) this.gaps.delete(gap)
      this.day = day
      this.seen.clear()
    }
    return day
  }
  record(kind: SignalKind, names: readonly string[], origin: RecallOrigin) {
    if (origin !== 'conversation' || !names.length) return
    try {
      const day = this.today()
      const pending = new Map<string, string>()
      for (const name of names) {
        const key = `${kind}:${name}`
        if (!this.seen.has(key)) pending.set(key, digest(name))
      }
      if (!pending.size) return
      const insert = this.db.prepare('INSERT OR IGNORE INTO learning_signal_day VALUES(?,?,?)')
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const value of pending.values()) insert.run(day, kind, value)
        this.db.exec('COMMIT')
      } catch (error) { this.db.exec('ROLLBACK'); throw error }
      if (this.seen.size + pending.size > 4096) this.seen.clear()
      for (const key of pending.keys()) this.seen.add(key)
    } catch { this.failed() }
  }
  // Only complete lines actually returned by ReadTool. The existing summary
  // projection uses file:line, which isn't stable across compaction of a log.
  logPage(path: string, lines: readonly string[], origin: RecallOrigin) {
    if (origin !== 'conversation' || !/^v:memory\/events\/\d{4}-\d{2}-\d{2}\.jsonl$/.test(path)) return
    const ids: string[] = []
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (typeof row?.id === 'string' && /^[0-9a-f]{64}$/.test(row.id) && `v:${row.path}` === path) ids.push(row.id)
      } catch { /* Not an identifiable learning event. */ }
    }
    this.record('logRead', ids, origin)
  }
  write(batch: string, path: string, revision: string, operation: MemoryWrite) {
    try {
      // Preserve a known create/update on exact-content recovery of the same receipt.
      this.db.prepare('INSERT OR IGNORE INTO learning_memory_write VALUES(?,?,?)').run(digest(batch, path, revision), this.today(), operation)
    } catch { this.failed() }
  }
  operations(receipts: [string, string, string][], signal?: AbortSignal) {
    const counts = { created: 0, updated: 0, unchanged: 0, unknown: receipts.length }
    const query = this.db.prepare(`SELECT operation FROM json_each(?) AS j
      CROSS JOIN learning_memory_write AS w WHERE w.receipt=j.value`)
    for (let i = 0; i < receipts.length; i += 256) {
      signal?.throwIfAborted()
      const keys = receipts.slice(i, i + 256).map(parts => digest(...parts))
      for (const { operation } of query.all(JSON.stringify(keys))) {
        if (operation === 'created' || operation === 'updated' || operation === 'unchanged') {
          counts[operation]++; counts.unknown--
        }
      }
    }
    return counts
  }
  /** Each target can have a different mature window. Batch indexed lookups;
   * never join on transcripts, prompt bodies or model request records. */
  firstDays(kind: SignalKind | 'wikiRead' | 'skillRead', ranges: [string, string, string][], signal?: AbortSignal) {
    const found = new Map<string, string>()
    const active = kind === 'wikiRead' || kind === 'skillRead'
    const source = kind === 'wikiRead' ? "memory_recall_v2 WHERE source='active' AND entry"
      : kind === 'skillRead' ? 'skill_read_day WHERE entry' : 'learning_signal_day WHERE kind=? AND target'
    const query = this.db.prepare(`SELECT j.key AS n, (SELECT day FROM ${source}=json_extract(j.value,'$[0]')
      AND day>=json_extract(j.value,'$[1]') AND day<json_extract(j.value,'$[2]') ORDER BY day LIMIT 1) AS first
      FROM json_each(?) AS j`)
    for (let i = 0; i < ranges.length; i += 256) {
      signal?.throwIfAborted()
      const chunk = ranges.slice(i, i + 256)
      const keys = active ? chunk : chunk.map(([key, from, to]) => [digest(key), from, to])
      for (const { n, first } of query.all(...(active ? [] : [kind]), JSON.stringify(keys))) {
        if (typeof first === 'string') found.set(chunk[Number(n)][0], first)
      }
    }
    return found
  }
}
