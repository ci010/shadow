import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { safePath } from '../../knowledge/safe-path.ts'
import { projectStoragePath } from '../../utils/data-paths.ts'
import type { ReflectionPoint } from '../../sessions/reflection-hook.ts'
import type { LearningLog } from './ledger.ts'
import type { LLMResponseUsage } from '../../providers/provider.ts'
import { parseTokenUsage } from '../../sessions/usage.ts'

const pointSchema = z.object({
  sessionId: z.string().startsWith('web:').max(512), physicalId: z.string().regex(/^[\w-]+$/).max(512),
  segmentIndex: z.number().int().nonnegative(), start: z.number().int().nonnegative(), end: z.number().int().positive(),
  inputId: z.string().min(1).max(1024), focus: z.string().max(8000).optional(), model: z.string().min(1).max(1024),
}).refine(p => p.end > p.start)
const workSchema = z.object({ point: pointSchema, scope: z.string(), route: z.string(), focuses: z.array(z.string()).max(6),
  inputs: z.array(z.string()).min(1), since: z.number().int().nonnegative() }).strict()
export type PendingReflection = z.infer<typeof workSchema>
type Outcome = 'note' | 'empty' | 'failed' | 'cancelled' | 'stale'
export type ReflectionReason = 'timeout' | 'cancelled' | 'shutdown' | 'invalid_response' | 'inference_failed'
  | 'source_unavailable' | 'source_changed' | 'disabled' | 'marker_replaced' | 'no_note'
const markerLimit = 2048, workBudget = 4 * 1024 * 1024, attemptLimit = 8192
const auditSource = z.tuple([pointSchema, z.string(), z.number().int().nonnegative()])
export interface AuditMarker {
  id: string; sessionId: string; physicalId: string; start: number; end: number; at: number; model: string
  status: string; noteId?: string; body?: string; recovered?: boolean; settledAt?: number
  failures?: number; replacedBy?: string; legacy?: boolean
}
export interface AuditAttempt {
  id: string; markerId: string; sessionId: string; at: number; startedAt: number; durationMs?: number
  outcome: string; trigger: string; reason?: string
  inputTokens?: number | null; outputTokens?: number | null; cachedTokens?: number | null
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const key = (point: ReflectionPoint) => digest([point.sessionId, point.physicalId, point.inputId])
const decode = (raw: unknown) => workSchema.parse(JSON.parse(String(raw)))
function asLog(work: Pick<PendingReflection, 'point'>, body: string, at: number, recovered: boolean): LearningLog {
  const { point } = work
  const what = `Physical messages [${point.start},${point.end}) (zero-based); ${recovered ? 'recovered from direct text only' : 'in-context observation, not authority'}\n${body}`
  const id = digest([key(point), what])
  return { id, origin: point.sessionId, path: `.learning/notes/${id}.md`, who: 'context-reflection', what,
    when: new Date(at).toISOString(), refs: [`v:sessions/${point.physicalId}/full`] }
}

/** Private, not a VFS mount. No transcript, inference prefix or tool payload is
 * persisted here. The ledger owns consumption, the outbox owns generation. */
export class NoteStore {
  private db: DatabaseSync
  constructor(workspace: string, projectId: string) {
    const root = projectStoragePath(workspace, '.learning')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    safePath(root)
    const file = projectStoragePath(workspace, '.learning', 'notes-v1.sqlite')
    try { closeSync(openSync(file, 'wx', 0o600)) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
    const stat = safePath(file)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe learning outbox')
    this.db = new DatabaseSync(file)
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), project TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending (physical TEXT PRIMARY KEY, token TEXT NOT NULL, work TEXT NOT NULL,
          failures INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS settled (token TEXT PRIMARY KEY, physical TEXT NOT NULL, end INTEGER NOT NULL,
          work TEXT NOT NULL, body TEXT, at INTEGER NOT NULL, recovered INTEGER NOT NULL, note_id TEXT UNIQUE);
        CREATE INDEX IF NOT EXISTS pending_session ON pending(json_extract(work,'$.point.sessionId'));
        CREATE INDEX IF NOT EXISTS pending_touched ON pending(touched) WHERE failures<3;
        CREATE INDEX IF NOT EXISTS settled_session ON settled(json_extract(work,'$.point.sessionId'));
        CREATE TEMP TABLE ready (note_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE INDEX ready_time ON ready(at);
        INSERT INTO ready SELECT note_id,at FROM settled WHERE note_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS settled_cursor ON settled(physical,end);
        CREATE TABLE IF NOT EXISTS attempts(at INTEGER NOT NULL, trigger TEXT NOT NULL, outcome TEXT NOT NULL,
          prompt INTEGER, completion INTEGER, cached INTEGER);
        CREATE INDEX IF NOT EXISTS attempts_at ON attempts(at);`)
      this.db.prepare('INSERT OR IGNORE INTO owner VALUES(1,?)').run(projectId)
      if (this.db.prepare('SELECT project FROM owner').get()?.project !== projectId) throw new Error('Foreign learning outbox')
      // Legacy attempts have no source. Keep their aggregate usage but never
      // guess an association by time, even if only one Note exists.
      this.transaction(() => {
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('attempts') WHERE name='marker_id'").get()) {
          this.db.exec(`ALTER TABLE attempts ADD COLUMN id TEXT;
            ALTER TABLE attempts ADD COLUMN marker_id TEXT;
            ALTER TABLE attempts ADD COLUMN started INTEGER;
            ALTER TABLE attempts ADD COLUMN reason TEXT;
            CREATE UNIQUE INDEX attempts_id ON attempts(id);
            CREATE INDEX attempts_marker ON attempts(marker_id);
            ALTER TABLE pending ADD COLUMN marker_id TEXT;
            ALTER TABLE pending ADD COLUMN marked INTEGER;
            ALTER TABLE settled ADD COLUMN marker_id TEXT;
            ALTER TABLE settled ADD COLUMN marked INTEGER;
            UPDATE pending SET marker_id=lower(hex(randomblob(16)));
            UPDATE settled SET marker_id=lower(hex(randomblob(16)));
            CREATE TABLE replaced(marker_id TEXT PRIMARY KEY, marked INTEGER, work TEXT NOT NULL,
              status TEXT NOT NULL, successor TEXT NOT NULL, at INTEGER NOT NULL);
            CREATE INDEX replaced_session ON replaced(json_extract(work,'$.point.sessionId'));
            CREATE INDEX replaced_at ON replaced(at);`)
        }
      })
    } catch (e) { this.db.close(); throw e }
  }
  close() { this.db.close() }
  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  forget(sessionId: string) {
    this.transaction(() => {
      for (const table of ['pending', 'settled', 'replaced']) {
        this.db.prepare(`DELETE FROM attempts WHERE marker_id IN
          (SELECT marker_id FROM ${table} WHERE json_extract(work,'$.point.sessionId')=?)`).run(sessionId)
      }
      this.db.prepare(`DELETE FROM replaced WHERE json_extract(work,'$.point.sessionId')=?`).run(sessionId)
      this.db.prepare(`DELETE FROM ready WHERE note_id IN
        (SELECT note_id FROM settled WHERE json_extract(work,'$.point.sessionId')=?)`).run(sessionId)
      this.db.prepare(`DELETE FROM pending WHERE json_extract(work,'$.point.sessionId')=?`).run(sessionId)
      this.db.prepare(`DELETE FROM settled WHERE json_extract(work,'$.point.sessionId')=?`).run(sessionId)
    })
  }
  postpone(work: PendingReflection, now: number) {
    this.db.prepare('UPDATE pending SET touched=? WHERE token=?').run(now, key(work.point))
  }

  // Coalesce repeated direct turns in one physical context. Never collapse a
  // boundary across a reset, a changed authority or a different model.
  mark(raw: ReflectionPoint, scope: string, now: number, route: string) {
    this.transaction(() => this.advance(pointSchema.parse(raw), scope, now, route))
  }
  private advance(point: ReflectionPoint, scope: string, now: number, route: string) {
    const { physicalId, inputId, focus } = point
    const prior = this.db.prepare('SELECT work,marker_id,marked FROM pending WHERE physical=?').get(physicalId)
    const old = prior && decode(prior.work)
    if (old && old.point.end >= point.end) return
    const high = this.db.prepare('SELECT MAX(end) AS high FROM settled WHERE physical=?').get(physicalId)?.high
    if (Number(high) >= point.end || this.db.prepare('SELECT 1 FROM settled WHERE token=?').get(key(point))) return
    const merge = old && old.scope === scope && old.route === route && old.point.model === point.model ? old : undefined
    point.start = Math.max(Number(high), Math.min(merge?.point.start ?? point.start, point.start))
    const focuses = merge?.focuses ?? []
    if (focus && focus !== focuses.at(-1)) focuses.push(focus.slice(0, 320))
    const work: PendingReflection = { point, scope, route, focuses: focuses.slice(-6), inputs: [...new Set([...(merge?.inputs ?? []), inputId])], since: merge?.since ?? now }
    const marker = randomUUID()
    if (old && prior) {
      // Keep only enough of the former work for source validation. Never
      // duplicate focus history or a growing list of recovery inputs.
      const source = { ...old, point: { ...old.point, focus: undefined }, inputs: [old.point.inputId], focuses: [], route: '' }
      this.db.prepare('INSERT INTO replaced VALUES(?,?,?,?,?,?)').run(prior.marker_id, prior.marked,
        JSON.stringify(source), merge ? 'merged' : 'superseded', marker, now)
    }
    this.db.prepare('INSERT OR REPLACE INTO pending(physical,token,work,touched,marker_id,marked) VALUES(?,?,?,?,?,?)')
      .run(physicalId, key(point), JSON.stringify(work), now, marker, now)
  }
  pending(point: ReflectionPoint): PendingReflection | undefined {
    const row = this.db.prepare('SELECT work FROM pending WHERE physical=? AND token=? AND failures<3').get(point.physicalId, key(point))
    return row && decode(row.work)
  }
  due(before: number) {
    return this.db.prepare('SELECT work FROM pending WHERE failures<3 AND touched<=? ORDER BY touched LIMIT 8').all(before).map(row => decode(row.work))
  }
  begin(work: PendingReflection, trigger: string, at: number) {
    if (!['idle', 'sleep', 'compact', 'recovery'].includes(trigger)) return
    const id = randomUUID()
    const result = this.db.prepare(`INSERT INTO attempts(id,marker_id,at,started,trigger,outcome)
      SELECT ?,marker_id,?,?,?,'unresolved' FROM pending WHERE physical=? AND token=? AND failures<3
        AND json_extract(work,'$.point.end')=? AND json_extract(work,'$.scope')=?`)
      .run(id, at, at, trigger, work.point.physicalId, key(work.point), work.point.end, work.scope)
    return result.changes ? id : undefined
  }
  finish(work: PendingReflection, id: string, outcome: Outcome, body: string | undefined, at: number,
    rawUsage?: LLMResponseUsage, reason?: ReflectionReason) {
    const usage = parseTokenUsage(rawUsage)
    this.transaction(() => {
      const attempt = this.db.prepare(`SELECT marker_id,trigger FROM attempts WHERE id=? AND outcome='unresolved'`).get(id)
      if (!attempt) return // forgotten while in flight; never resurrect or affect a new marker
      if (outcome === 'note' || outcome === 'empty') {
        const removed = this.db.prepare('DELETE FROM pending WHERE physical=? AND marker_id=? RETURNING marked')
          .get(work.point.physicalId, attempt.marker_id)
        if (removed) {
          const recovered = attempt.trigger === 'recovery'
          const noteId = body ? asLog(work, body, at, recovered).id : null
          this.db.prepare('INSERT INTO settled VALUES(?,?,?,?,?,?,?,?,?,?)').run(key(work.point), work.point.physicalId, work.point.end,
            JSON.stringify(work), body ?? null, at, Number(recovered), noteId, attempt.marker_id, removed.marked)
          if (noteId) this.db.prepare('INSERT INTO ready VALUES(?,?)').run(noteId, at)
        } else { outcome = 'stale'; reason = 'marker_replaced' }
      } else if (outcome === 'failed') {
        this.db.prepare('UPDATE pending SET failures=failures+1,touched=? WHERE physical=? AND marker_id=?')
          .run(at, work.point.physicalId, attempt.marker_id)
      }
      this.db.prepare('UPDATE attempts SET at=?,outcome=?,reason=?,prompt=?,completion=?,cached=? WHERE id=?')
        .run(at, outcome, reason ?? null, usage?.promptTokens ?? null, usage?.completionTokens ?? null, usage?.cachedTokens ?? null, id)
      const cutoff = at - 65 * 86_400_000
      this.db.prepare('DELETE FROM attempts WHERE at<?').run(cutoff)
      this.db.prepare('DELETE FROM replaced WHERE at<? AND NOT EXISTS (SELECT 1 FROM attempts WHERE marker_id=replaced.marker_id)').run(cutoff)
    })
  }
  // The immutable ledger view is authoritative. This connection-local index is
  // rebuilt on open, so a crash between journals cannot acknowledge a Note.
  private projected?: readonly string[]
  inventory(authorized: (work: PendingReflection) => boolean, ids?: readonly string[], consumed?: readonly string[]): LearningLog[] {
    if (!ids && consumed && consumed !== this.projected) {
      // Retries may finish out of creation order. Never assume append order.
      this.db.prepare('DELETE FROM ready WHERE note_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(consumed))
      this.projected = consumed
    }
    const rows = ids ? this.db.prepare('SELECT * FROM settled WHERE note_id IN (SELECT value FROM json_each(?))').iterate(JSON.stringify(ids))
      : this.db.prepare('SELECT s.* FROM ready r CROSS JOIN settled s ON r.note_id=s.note_id ORDER BY r.at,r.rowid').iterate()
    const logs: LearningLog[] = []
    for (const row of rows) {
      const work = decode(row.work)
      if (!authorized(work) || key(work.point) !== row.token) continue
      const note = asLog(work, String(row.body), Number(row.at), !!row.recovered)
      if (note.id === row.note_id) logs.push(note)
    }
    return logs
  }
  // Bound each stream independently before authorization. octet_length reads
  // SQLite record headers without materializing large coalesced input lists.
  private *auditRows() {
    const columns = {
      pending: `token,failures,CASE WHEN failures>=3 THEN 'parked' ELSE 'pending' END AS status`,
      replaced: 'successor,status',
      settled: `token,note_id,at AS settled_at,recovered,CASE WHEN note_id IS NULL THEN 'empty' ELSE 'note' END AS status`,
    }
    for (const [table, fields] of Object.entries(columns)) {
      const sizes = this.db.prepare(`SELECT octet_length(work) AS bytes FROM ${table} ORDER BY rowid DESC LIMIT ?`)
      let budget = workBudget, limit = 0
      for (const { bytes } of sizes.iterate(markerLimit + 1)) {
        budget -= Number(bytes)
        if (limit === markerLimit || budget < 0) { yield null; break }
        limit++
      }
      yield* this.db.prepare(`SELECT marker_id,marked,${fields},json_extract(work,'$.point','$.scope','$.since') AS source
        FROM ${table} ORDER BY rowid DESC LIMIT ?`).iterate(limit)
    }
  }
  audit(authorized: (work: Pick<PendingReflection, 'point' | 'scope'>) => boolean, noteId?: string) {
    const markers = new Map<string, AuditMarker>(), attempts: AuditAttempt[] = []
    let truncated = false
    for (const row of this.auditRows()) {
      if (!row) { truncated = true; continue }
      const [point, scope, since] = auditSource.parse(JSON.parse(String(row.source)))
      const work = { point, scope }
      if (!authorized(work) || (row.token != null && key(point) !== row.token)) continue
      const { sessionId, physicalId, start, end, model } = point
      const id = String(row.marker_id)
      // Legacy 'since' dates the oldest input in a possibly merged range.
      const marker: AuditMarker = { id, sessionId, physicalId, start, end, model, status: String(row.status),
        at: Number(row.marked ?? since) }
      if (row.marked == null) marker.legacy = true
      if (row.failures != null) marker.failures = Number(row.failures)
      if (row.successor != null) marker.replacedBy = String(row.successor)
      if (row.settled_at != null) {
        marker.settledAt = Number(row.settled_at)
        marker.recovered = !!row.recovered
        if (row.note_id != null) marker.noteId = String(row.note_id)
        if (noteId && marker.noteId === noteId) {
          const body = this.db.prepare('SELECT body FROM settled WHERE note_id=? AND marker_id=?').get(noteId, id)?.body
          if (typeof body === 'string' && asLog(work, body, marker.settledAt, marker.recovered).id === noteId) marker.body = body
        }
      }
      markers.set(id, marker)
    }
    for (const marker of markers.values()) {
      if (marker.replacedBy && markers.get(marker.replacedBy)?.sessionId !== marker.sessionId) delete marker.replacedBy
    }
    let scanned = 0
    for (const row of this.db.prepare('SELECT * FROM attempts ORDER BY rowid DESC LIMIT ?').iterate(attemptLimit + 1)) {
      if (++scanned > attemptLimit) { truncated = true; break }
      if (row.marker_id == null) continue
      const marker = markers.get(String(row.marker_id))
      if (!marker) continue
      const at = Number(row.at), startedAt = Number(row.started)
      attempts.push({ id: String(row.id), markerId: marker.id, sessionId: marker.sessionId, at, startedAt,
        ...(row.outcome !== 'unresolved' ? { durationMs: Math.max(0, at - startedAt) } : {}),
        outcome: String(row.outcome), trigger: String(row.trigger), ...(row.reason ? { reason: String(row.reason) } : {}),
        inputTokens: row.prompt == null ? null : Number(row.prompt), outputTokens: row.completion == null ? null : Number(row.completion),
        cachedTokens: row.cached == null ? null : Number(row.cached) })
    }
    return { markers: [...markers.values()], attempts, truncated }
  }
  profile(from: number, asOf: number) {
    const counts = this.db.prepare(`SELECT COUNT(*) AS attempts, COUNT(prompt) AS metered, SUM(prompt) AS inputTokens,
      SUM(completion) AS outputTokens, SUM(cached) AS cachedTokens, COUNT(cached) AS cacheReports,
      COUNT(*) FILTER(WHERE outcome='note') AS notes, COUNT(*) FILTER(WHERE outcome='empty') AS empty,
      COUNT(*) FILTER(WHERE outcome='failed') AS failed, COUNT(*) FILTER(WHERE outcome='cancelled') AS cancelled,
      COUNT(*) FILTER(WHERE outcome='stale') AS stale, COUNT(*) FILTER(WHERE trigger='recovery') AS recoveryAttempts
      FROM attempts WHERE outcome!='unresolved' AND at>=? AND at<?`).get(from, asOf)!
    const backlog = this.db.prepare(`SELECT COUNT(*) AS pending, COUNT(*) FILTER(WHERE failures>=3) AS parked,
      MIN(json_extract(work,'$.since')) AS oldest FROM pending`).get()!
    return { attempts: Number(counts.attempts), metered: Number(counts.metered),
      inputTokens: counts.inputTokens == null ? null : Number(counts.inputTokens),
      outputTokens: counts.outputTokens == null ? null : Number(counts.outputTokens),
      cachedTokens: counts.cachedTokens == null ? null : Number(counts.cachedTokens), cacheReports: Number(counts.cacheReports),
      notes: Number(counts.notes), empty: Number(counts.empty), failed: Number(counts.failed), cancelled: Number(counts.cancelled),
      stale: Number(counts.stale), recoveryAttempts: Number(counts.recoveryAttempts), pending: Number(backlog.pending),
      parked: Number(backlog.parked), oldestPendingAt: backlog.oldest == null ? null : new Date(Number(backlog.oldest)).toISOString() }
  }
}
