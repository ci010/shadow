import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { safePath } from '../../knowledge/service.ts'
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
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const key = (point: ReflectionPoint) => digest([point.sessionId, point.physicalId, point.inputId])
const decode = (raw: unknown) => workSchema.parse(JSON.parse(String(raw)))
function asLog(work: PendingReflection, body: string, at: number, recovered: boolean): LearningLog {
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
    } catch (e) { this.db.close(); throw e }
  }
  close() { this.db.close() }
  forget(sessionId: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`DELETE FROM ready WHERE note_id IN
        (SELECT note_id FROM settled WHERE json_extract(work,'$.point.sessionId')=?)`).run(sessionId)
      this.db.prepare(`DELETE FROM pending WHERE json_extract(work,'$.point.sessionId')=?`).run(sessionId)
      this.db.prepare(`DELETE FROM settled WHERE json_extract(work,'$.point.sessionId')=?`).run(sessionId)
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  postpone(work: PendingReflection, now: number) {
    this.db.prepare('UPDATE pending SET touched=? WHERE token=?').run(now, key(work.point))
  }

  // Coalesce repeated direct turns in one physical context. Never collapse a
  // boundary across a reset, a changed authority or a different model.
  mark(raw: ReflectionPoint, scope: string, now: number, route: string) {
    const point = pointSchema.parse(raw) // strip transient infer/trigger if present
    const { physicalId, inputId, focus } = point
    const prior = this.db.prepare('SELECT work FROM pending WHERE physical=?').get(physicalId)
    const old = prior && decode(prior.work)
    if (old && old.point.end >= point.end) return
    const high = this.db.prepare('SELECT MAX(end) AS high FROM settled WHERE physical=?').get(physicalId)?.high
    if (Number(high) >= point.end || this.db.prepare('SELECT 1 FROM settled WHERE token=?').get(key(point))) return
    const merge = old && old.scope === scope && old.route === route && old.point.model === point.model ? old : undefined
    point.start = Math.max(Number(high), Math.min(merge?.point.start ?? point.start, point.start))
    const focuses = merge?.focuses ?? []
    if (focus && focus !== focuses.at(-1)) focuses.push(focus.slice(0, 320))
    const work: PendingReflection = { point, scope, route, focuses: focuses.slice(-6), inputs: [...new Set([...(merge?.inputs ?? []), inputId])], since: merge?.since ?? now }
    this.db.prepare('INSERT OR REPLACE INTO pending(physical,token,work,touched) VALUES(?,?,?,?)')
      .run(physicalId, key(point), JSON.stringify(work), now)
  }
  pending(point: ReflectionPoint): PendingReflection | undefined {
    const row = this.db.prepare('SELECT work FROM pending WHERE physical=? AND token=? AND failures<3').get(point.physicalId, key(point))
    return row && decode(row.work)
  }
  due(before: number) {
    return this.db.prepare('SELECT work FROM pending WHERE failures<3 AND touched<=? ORDER BY touched LIMIT 8').all(before).map(row => decode(row.work))
  }
  finish(work: PendingReflection, trigger: string, outcome: Outcome, body: string | undefined, at: number, rawUsage?: LLMResponseUsage) {
    const token = key(work.point), usage = parseTokenUsage(rawUsage)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (outcome === 'note' || outcome === 'empty') {
        const removed = this.db.prepare('DELETE FROM pending WHERE token=? AND work=?').run(token, JSON.stringify(work))
        if (removed.changes) {
          const noteId = body ? asLog(work, body, at, trigger === 'recovery').id : null
          this.db.prepare('INSERT INTO settled VALUES(?,?,?,?,?,?,?,?)').run(token, work.point.physicalId, work.point.end,
            JSON.stringify(work), body ?? null, at, Number(trigger === 'recovery'), noteId)
          if (noteId) this.db.prepare('INSERT INTO ready VALUES(?,?)').run(noteId, at)
        } else outcome = 'stale'
      } else if (outcome === 'failed') {
        this.db.prepare('UPDATE pending SET failures=failures+1,touched=? WHERE token=?').run(at, token)
      }
      this.db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?)').run(at, trigger, outcome,
        usage?.promptTokens ?? null, usage?.completionTokens ?? null, usage?.cachedTokens ?? null)
      this.db.prepare('DELETE FROM attempts WHERE at<?').run(at - 65 * 86_400_000)
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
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
  profile(from: number, asOf: number) {
    const counts = this.db.prepare(`SELECT COUNT(*) AS attempts, COUNT(prompt) AS metered, SUM(prompt) AS inputTokens,
      SUM(completion) AS outputTokens, SUM(cached) AS cachedTokens, COUNT(cached) AS cacheReports,
      COUNT(*) FILTER(WHERE outcome='note') AS notes, COUNT(*) FILTER(WHERE outcome='empty') AS empty,
      COUNT(*) FILTER(WHERE outcome='failed') AS failed, COUNT(*) FILTER(WHERE outcome='cancelled') AS cancelled,
      COUNT(*) FILTER(WHERE outcome='stale') AS stale, COUNT(*) FILTER(WHERE trigger='recovery') AS recoveryAttempts
      FROM attempts WHERE at>=? AND at<?`).get(from, asOf)!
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
