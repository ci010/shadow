import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../utils/sqlite.ts'

const day = 86_400_000
export const retentionDays = { debug: 7, normal: 14, error: 90, hourly: 365 } as const
export interface RetentionReport { spans: number; logs: number; traces: number }

// A trace is the unit of expiry, including duplicate exports, children and logs.
// Unknown times, unfinished spans and invalid identities never make a trace older.
const spanTime = `CASE WHEN start_time > 0 AND end_time >= start_time THEN end_time END`
const logTime = `CASE WHEN time > 0 THEN time END`
const logError = `(severity >= 17 OR upper(trim(severity_text)) IN ('ERROR','ERROR2','ERROR3','ERROR4','FATAL','FATAL2','FATAL3','FATAL4'))`
const spanError = `(status_code = 2)`
const linked = `trace_id IS NOT NULL AND trace_id <> ''`
const standalone = `(trace_id IS NULL OR trace_id = '')`
const standaloneExpiry = `${standalone} AND time > 0 AND time < CASE
  WHEN ${logError} THEN $error WHEN severity BETWEEN 1 AND 8 THEN $debug ELSE $normal END`

function cutoffs(now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('Invalid telemetry clock')
  return { $debug: now - retentionDays.debug * day, $normal: now - retentionDays.normal * day, $error: now - retentionDays.error * day }
}

// Keep totals only, never IDs, names supplied by exporters, arguments or text.
function initRollups(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS otel_hourly (
    hour_ms INTEGER NOT NULL, kind TEXT NOT NULL, samples INTEGER NOT NULL,
    errors INTEGER NOT NULL, total_value REAL NOT NULL, max_value REAL NOT NULL,
    PRIMARY KEY (hour_ms, kind)
  ) WITHOUT ROWID`)
}

/** Selection SQL comes only from the two fixed policies below. Aggregate and
 * remove the exact same rows under the caller's transaction. */
function expire(db: DatabaseSync, kind: 'spans' | 'logs', where: string) {
  const span = kind === 'spans'
  const time = span ? 'end_time' : 'time'
  const duration = span ? 'end_time - start_time' : '0.0'
  const source = `FROM otel_${kind} WHERE ${where}`
  db.exec(`INSERT INTO otel_hourly (hour_ms, kind, samples, errors, total_value, max_value)
    SELECT CAST(${time} / 3600000 AS INTEGER) * 3600000, '${kind}', count(*),
      sum(CASE WHEN ${span ? spanError : logError} THEN 1 ELSE 0 END),
      total(${duration}), max(${duration}) ${source} GROUP BY 1
    ON CONFLICT(hour_ms,kind) DO UPDATE SET
      samples = samples + excluded.samples, errors = errors + excluded.errors,
      total_value = total_value + excluded.total_value, max_value = max(max_value, excluded.max_value)`)
  if (span) db.exec(`DELETE FROM otel_session_span_index WHERE row_id IN (SELECT id ${source})`)
  return Number(db.prepare(`DELETE ${source}`).run().changes)
}

const expiredTraces = `SELECT trace_id, sum(is_span) AS spans, count(*) - sum(is_span) AS logs
  FROM (
    SELECT trace_id, ${spanTime} AS stamp, ${spanError} AS failed, 1 AS is_span FROM otel_spans WHERE ${linked}
    UNION ALL
    SELECT trace_id, ${logTime}, ${logError}, 0 FROM otel_logs WHERE ${linked}
  ) GROUP BY trace_id
  HAVING count(stamp) = count(*) AND max(stamp) < CASE WHEN max(failed) THEN $error ELSE $normal END`

/** Full scan for CLI only. The write mode is exclusively for an offline copy.
 * Preview mode does not create tables, write checkpoints or touch the watermark. */
export function sweepTelemetry(db: DatabaseSync, nowMs: number, options: { dryRun: boolean }): RetentionReport {
  const dates = cutoffs(nowMs)
  const traceDates = { $normal: dates.$normal, $error: dates.$error }
  return transaction(db, () => {
    if (options.dryRun) {
      const row = db.prepare(`SELECT count(*) AS traces, coalesce(sum(spans),0) AS spans,
        coalesce(sum(logs),0) AS logs FROM (${expiredTraces})`).get(traceDates)!
      const single = db.prepare(`SELECT count(*) n FROM otel_logs WHERE ${standaloneExpiry}`).get(dates)!
      return { spans: Number(row.spans), logs: Number(row.logs) + Number(single.n), traces: Number(row.traces) }
    }
    initRollups(db)
    db.exec('CREATE TEMP TABLE sweep_trace_ids (trace_id TEXT PRIMARY KEY) WITHOUT ROWID')
    const traces = Number(db.prepare(`INSERT INTO temp.sweep_trace_ids SELECT trace_id FROM (${expiredTraces})`).run(traceDates).changes)
    const where = 'trace_id IN (SELECT trace_id FROM temp.sweep_trace_ids)'
    const spans = expire(db, 'spans', where)
    const linkedLogs = expire(db, 'logs', where)
    // No text interpolation of timestamps or other external input into a predicate.
    db.prepare(`CREATE TEMP TABLE sweep_log_ids AS SELECT id FROM otel_logs WHERE ${standaloneExpiry}`).run(dates)
    const logs = linkedLogs + expire(db, 'logs', 'id IN (SELECT id FROM temp.sweep_log_ids)')
    db.exec('DROP TABLE temp.sweep_trace_ids; DROP TABLE temp.sweep_log_ids')
    return { spans, logs, traces }
  })
}

const inventoryPrefix = '[sessions] Cannot resolve inference defaults for '

/** Optional historical repair, never scheduled online. For this one noisy
 * console site keep the oldest and newest example for each exact signature
 * per UTC hour. The stable time order also makes repeated passes idempotent.
 * Exclude rows eligible for ordinary expiry to keep estimates additive. */
export function foldInventoryErrors(db: DatabaseSync, now: number, dryRun: boolean) {
  const dates = cutoffs(now)
  return transaction(db, () => {
    if (!dryRun) {
      initRollups(db)
      db.exec('CREATE TEMP TABLE fold_ids(id INTEGER PRIMARY KEY)')
    }
    const mark = dryRun ? undefined : db.prepare('INSERT INTO temp.fold_ids VALUES (?)')
    const rows = db.prepare(`SELECT id, time, octet_length(body) AS bytes,
      json_array(trace_id, span_id, body, attributes, resource) AS signature
      FROM otel_logs INDEXED BY idx_logs_time
      WHERE time >= ? AND time < ? AND time = observed_time AND severity=17 AND severity_text='ERROR'
        AND scope=? AND substr(body,1,?)=?
        AND coalesce(octet_length(body),0) + coalesce(octet_length(attributes),0) + coalesce(octet_length(resource),0)
          + coalesce(octet_length(trace_id),0) + coalesce(octet_length(span_id),0) <= 16384
      ORDER BY time DESC, id ASC`)
    // Never persist keys, payloads or individual identifiers in rollups. If a
    // bucket is full, leave new groups untouched rather than guessing equality.
    const seen = new Map<string, { middle?: { id: number; bytes: number } }>()
    const prefix = '{"stringValue":"' + inventoryPrefix
    let hour = -1, used = 0, foldedLogs = 0, foldedBodyBytes = 0
    for (const row of rows.iterate(dates.$error, dates.$debug, '{"name":"shadow-console","version":"0.1.0"}', prefix.length, prefix)) {
      const bucket = Math.floor(Number(row.time) / 3600000)
      if (hour !== bucket) { seen.clear(); hour = bucket; used = 0 }
      const signature = String(row.signature)
      const group = seen.get(signature)
      if (!group) {
        if (seen.size >= 16384 || used + signature.length > 8 * 1024 * 1024) continue
        seen.set(signature, {})
        used += signature.length
        continue
      }
      if (group.middle) {
        mark?.run(group.middle.id)
        foldedLogs++
        foldedBodyBytes += group.middle.bytes
      }
      group.middle = { id: Number(row.id), bytes: Number(row.bytes) }
    }
    if (!dryRun) {
      const removed = expire(db, 'logs', 'id IN (SELECT id FROM temp.fold_ids)')
      if (removed !== foldedLogs) throw new Error('Unexpected telemetry fold count')
      db.exec('DROP TABLE temp.fold_ids')
    }
    return { foldedLogs, foldedBodyBytes }
  })
}

// Online maintenance only examines rows created after this feature was first
// enabled. Pre-existing diagnostics require an explicit offline snapshot. Scan
// by monotonic ingestion ID, not timestamp: exporters can send old data late.
const page = 256
const traceLimit = 512
const bytesLimit = 2 * 1024 * 1024
const groupLimit = 32

type Kind = 'logs' | 'spans'
type Item = { id: number; trace: string | null; stamp: number | null; failed: number; debug: number; bytes: number }
function columns(kind: Kind) {
  const span = kind === 'spans'
  const payload = span ? ['events', 'attributes', 'resource', 'status_message'] : ['body', 'attributes', 'resource']
  return `id, trace_id trace, ${span ? spanTime : logTime} stamp, ${span ? spanError : logError} failed,
    ${span ? '0' : 'severity BETWEEN 1 AND 8'} debug,
    ${payload.map(k => `coalesce(octet_length(${k}),0)`).join(' + ')} bytes`
}

/** Bounded sweeps on the owning connection. Larger traces are left intact for
 * offline compaction. Never issue VACUUM or a forced checkpoint on a live DB. */
export class TelemetryRetention {
  private readonly floor: Record<Kind, number>
  private readonly cursor: Record<Kind, number>
  private readonly created: number
  private readonly next: Record<Kind, number> = { logs: 0, spans: 0 }
  private nextRollupPrune = 0
  private readonly large = new Set<string>()

  private skipLarge(trace: string) {
    if (trace.length > 128) return
    if (this.large.size >= 1024) this.large.delete(this.large.values().next().value!)
    this.large.add(trace)
  }

  constructor(private readonly db: DatabaseSync, now: number) {
    transaction(db, () => {
      initRollups(db)
      db.exec(`CREATE TABLE IF NOT EXISTS otel_retention (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), logs INTEGER NOT NULL, spans INTEGER NOT NULL, created INTEGER NOT NULL
      )`)
      db.prepare(`INSERT OR IGNORE INTO otel_retention VALUES(1,
        (SELECT coalesce(max(id),0) FROM otel_logs), (SELECT coalesce(max(id),0) FROM otel_spans), ?)`).run(now)
    })
    const row = db.prepare('SELECT logs, spans, created FROM otel_retention WHERE singleton=1').get()!
    this.created = Number(row.created)
    this.floor = { logs: Number(row.logs), spans: Number(row.spans) }
    if (![this.created, ...Object.values(this.floor)].every(v => Number.isSafeInteger(v) && v >= 0)) throw new Error('Invalid telemetry retention boundary')
    this.cursor = { ...this.floor }
  }

  /** Returns false when neither stream has a backlog. Never hold a transaction
   * across an await or split a trace to fit one pass. */
  step(now: number, active: ReadonlySet<string>): boolean {
    const dates = cutoffs(now)
    if (now >= this.nextRollupPrune) {
      this.db.prepare('DELETE FROM otel_hourly WHERE hour_ms < ?').run(now - retentionDays.hourly * day)
      this.nextRollupPrune = now + day
    }
    if (this.created > dates.$debug) return false
    const start = performance.now()
    const after = { ...this.cursor }
    const picked: Record<Kind, number[]> = { logs: [], spans: [] }
    const visited = new Set<string>()
    const byTrace = (k: Kind) => this.db.prepare(`SELECT ${columns(k)} FROM otel_${k} WHERE trace_id = ? LIMIT ${traceLimit + 1}`)
    let bytes = 0, examined = 0
    const finished = new Set<Kind>()
    transaction(this.db, () => {
      const logs = byTrace('logs'), spans = byTrace('spans')
      for (const k of ['logs', 'spans'] as const) {
        if (this.next[k] > now) continue
        if (examined && performance.now() - start > 5) break
        const rows = this.db.prepare(`SELECT ${columns(k)} FROM otel_${k} WHERE id > ? ORDER BY id LIMIT ${page}`).all(after[k]) as Item[]
        let consumed = 0
        for (const row of rows) {
          const selected = picked.logs.length + picked.spans.length
          if (examined && (performance.now() - start > 5 || bytes >= bytesLimit || visited.size >= groupLimit || selected >= page)) break
          const previous = after[k]
          consumed++; examined++
          after[k] = row.id
          const cutoff = row.failed ? dates.$error : !row.trace && row.debug ? dates.$debug : dates.$normal
          if (!row.stamp || row.stamp >= cutoff) continue
          if (!row.trace) {
            if (k !== 'logs' || row.bytes > bytesLimit) continue
            if (bytes + row.bytes > bytesLimit) { after[k] = previous; consumed--; break }
            picked.logs.push(row.id); bytes += row.bytes
            continue
          }
          if (visited.has(row.trace) || active.has(row.trace) || this.large.has(row.trace)) continue
          visited.add(row.trace)
          const groupLogs = logs.all(row.trace) as Item[]
          if (groupLogs.length > traceLimit) { this.skipLarge(row.trace); continue }
          if (groupLogs.some(x => x.id <= this.floor.logs)) continue
          const groupSpans = spans.all(row.trace) as Item[]
          if (groupSpans.length + groupLogs.length > traceLimit) { this.skipLarge(row.trace); continue }
          if (groupSpans.some(x => x.id <= this.floor.spans)) continue
          const group = [...groupLogs, ...groupSpans]
          const limit = group.some(x => x.failed) ? dates.$error : dates.$normal
          if (group.some(x => !x.stamp || x.stamp >= limit)) continue
          const size = group.reduce((total, x) => total + x.bytes, 0)
          if (size > bytesLimit) { this.skipLarge(row.trace); continue }
          // A single 257–512 row trace may occupy a whole pass. Never add it
          // after other rows or exceed the cumulative payload budget.
          if (bytes + size > bytesLimit || (selected && selected + group.length > page)) {
            after[k] = previous; consumed--; break
          }
          bytes += size
          picked.logs.push(...groupLogs.map(x => x.id))
          picked.spans.push(...groupSpans.map(x => x.id))
        }
        if (consumed === rows.length && rows.length < page) {
          after[k] = this.floor[k]
          finished.add(k)
        }
      }
      for (const k of ['logs', 'spans'] as const) {
        if (!picked[k].length) continue
        // Only positive integer primary keys from the current snapshot enter SQL.
        if (picked[k].some(id => !Number.isSafeInteger(id) || id <= this.floor[k])) throw new Error('Invalid telemetry row ID')
        expire(this.db, k, `id IN (${picked[k].join(',')})`)
      }
    })
    for (const k of ['logs', 'spans'] as const) {
      this.cursor[k] = after[k]
      if (finished.has(k)) this.next[k] = now + 6 * 3600_000
    }
    const backlog = this.next.logs <= now || this.next.spans <= now
    if (!backlog) this.large.clear()
    return backlog
  }
}

const hostSeries = ['window', 'uptime', 'rss', 'heap_used', 'external', 'cpu_cores', 'event_loop.utilization',
  'event_loop.utilization_available', 'gc.duration', 'gc.count', 'event_loop.delay_p99', 'event_loop.delay_max']

/** Preserve the count/sum/peak of expiring native gauges, not OTLP attributes
 * or arbitrary external metric names. A mean of window P99s is not an hourly P99. */
export function rollupHostSamples(db: DatabaseSync, beforeMs: number, scope: string) {
  transaction(db, () => {
    initRollups(db)
    const selection = `SELECT id FROM otel_metrics WHERE time < ? AND scope = ? AND name GLOB 'shadow.host.*'
      ORDER BY time, id LIMIT 2048`
    db.prepare(`INSERT INTO otel_hourly (hour_ms, kind, samples, errors, total_value, max_value)
      SELECT CAST(time / 3600000 AS INTEGER) * 3600000, name, count(*), 0, total(value), max(value)
      FROM (SELECT time, name, CASE WHEN json_valid(data) THEN json_extract(data, '$.asDouble') END value
        FROM otel_metrics WHERE id IN (${selection}))
      WHERE name IN (${hostSeries.map(() => '?').join(',')}) AND typeof(value) IN ('integer','real') AND value BETWEEN 0 AND 1e100
      GROUP BY 1, 2 ON CONFLICT(hour_ms,kind) DO UPDATE SET samples = samples + excluded.samples,
        total_value = total_value + excluded.total_value, max_value = max(max_value, excluded.max_value)`)
      .run(beforeMs, scope, ...hostSeries.map(name => 'shadow.host.' + name))
    db.prepare(`DELETE FROM otel_metrics WHERE id IN (${selection})`).run(beforeMs, scope)
  })
}
