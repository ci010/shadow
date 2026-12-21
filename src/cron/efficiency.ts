import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { LearningRuntime } from '../agent/learning/pipelines.ts'
import type { ReflectionOverviewCache } from '../agent/learning/overview-cache.ts'
import type { AutomationEfficiency, AutomationStop, AutomationTrigger, SourceScan } from './profile-contract.ts'
import { LEARNING_AUTOMATIONS, SYSTEM_AUTOMATIONS } from './contracts.ts'

const day = 86_400_000
const features = new Set<string>([SYSTEM_AUTOMATIONS.organizer.id, ...Object.values(LEARNING_AUTOMATIONS).map(job => job.id)])
const reads = () => ({ pages: 0, bytes: 0, withinRunBytes: 0, priorRunBytes: 0, crossPipelineBytes: 0, unseenBytes: 0, clippedPages: 0 })
const scan = () => ({ segments: 0, messages: 0, selectedMessages: 0, durationMs: 0, overviewBytes: 0 })
const breakdown = () => ({ count: 0, ...scan(), readBytes: 0, priorRunBytes: 0 })

/** Only complete lines at identical coordinates. Fingerprints never leave this Project's
 * bounded, volatile cache. Each byte is classified against the most recent match. */
export class AutomationEfficiencyIndex {
  private active = new Map<string, { feature: string; serial: number; reads: ReturnType<typeof reads> }>()
  private recent = new Map<string, { feature: string; serial: number; at: number }>()
  private serial = 0
  private since: number
  private gap = false
  private pruneAt = 0

  constructor(private db: DatabaseSync, private now = Date.now) {
    this.since = now()
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS automation_sampling (id INTEGER PRIMARY KEY CHECK(id=1), since INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS automation_check (feature TEXT, at INTEGER, cause TEXT, stop TEXT, admitted INTEGER, retry INTEGER,
          stall TEXT, pages INTEGER, bytes INTEGER, withinRun INTEGER, priorRun INTEGER, crossPipeline INTEGER, clipped INTEGER,
          scanned INTEGER, segments INTEGER, messages INTEGER, selected INTEGER, duration INTEGER, overview INTEGER, stale INTEGER);
        CREATE INDEX IF NOT EXISTS automation_check_window ON automation_check(feature,at);
        CREATE INDEX IF NOT EXISTS automation_check_age ON automation_check(at);
        CREATE TABLE IF NOT EXISTS automation_scan_hints (feature TEXT, at INTEGER, hits INTEGER, rechecks INTEGER);
        CREATE INDEX IF NOT EXISTS automation_scan_hints_age ON automation_scan_hints(at)`)
      db.prepare('INSERT OR IGNORE INTO automation_sampling VALUES(1,?)').run(this.since)
      this.since = Number(db.prepare('SELECT since FROM automation_sampling WHERE id=1').get()!.since)
    } catch { this.gap = true }
  }

  page(session: string, path: string, start: number, lines: readonly string[], clipped: boolean): void {
    const run = this.active.get(session)
    if (!run || !/^v:(sessions|skills|memory)\//.test(path)) return
    const tally = run.reads, at = this.now()
    tally.pages++
    if (clipped) tally.clippedPages++
    const prefix = createHash('sha256').update(path).update('\0')
    for (const [i, text] of lines.entries()) {
      if (!text) continue
      const key = prefix.copy().update(String(start + i)).update('\0').update(text).digest('base64')
      const size = Buffer.byteLength(text), previous = this.recent.get(key)
      tally.bytes += size
      if (previous && at >= previous.at && at - previous.at <= day) {
        if (previous.serial === run.serial) tally.withinRunBytes += size
        else if (previous.feature === run.feature) tally.priorRunBytes += size
        else tally.crossPipelineBytes += size
      }
      this.recent.delete(key)
      this.recent.set(key, { feature: run.feature, serial: run.serial, at })
      if (this.recent.size > 32_768) this.recent.delete(this.recent.keys().next().value!)
    }
  }

  begin(feature: string, trigger: AutomationTrigger) {
    const run = { feature, serial: ++this.serial, reads: reads() }
    let session: string | undefined, retry = false, stall: 'repeated' | 'failed' | undefined
    return {
      admit: (id: string, repeated = false) => {
        session = id
        retry = repeated
        this.active.set(id, run)
      },
      onStall: (reason: 'repeated' | 'failed') => { stall ??= reason },
      finish: (stop: AutomationStop, source?: SourceScan, staleTopics = 0) => {
        if (session) this.active.delete(session)
        const at = this.now(), r = run.reads, s = source ?? scan()
        try {
          if (at >= this.pruneAt) {
            this.db.prepare('DELETE FROM automation_check WHERE at < ?').run(at - 31 * day)
            this.db.prepare('DELETE FROM automation_scan_hints WHERE at < ?').run(at - 31 * day)
            this.pruneAt = at + 3_600_000
          }
          if (this.gap) {
            this.db.prepare('INSERT OR REPLACE INTO automation_sampling VALUES(1,?)').run(at)
            this.since = at
            this.gap = false
          }
          this.db.prepare('INSERT INTO automation_check VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
            feature, at, trigger, stop, Number(!!session), Number(retry), stall ?? null,
            r.pages, r.bytes, r.withinRunBytes, r.priorRunBytes, r.crossPipelineBytes, r.clippedPages,
            Number(!!source), s.segments, s.messages, s.selectedMessages, s.durationMs, s.overviewBytes, staleTopics)
          // A separate, additive table leaves older builds' positional inserts valid.
          if (source?.cacheHits !== undefined && source.rechecks !== undefined) {
            this.db.prepare('INSERT INTO automation_scan_hints VALUES(?,?,?,?)').run(feature, at, source.cacheHits, source.rechecks)
          }
        } catch { this.gap = true } // An unavailable stats index cannot fail or replay a check.
      },
    }
  }

  summary(feature: string, from: number, asOf: number): AutomationEfficiency | undefined {
    if (!features.has(feature)) return
    try {
      const rows = this.db.prepare(`SELECT cause, stop, admitted AS admittedFlag, retry AS retryFlag,
        count(*) AS checks, sum(admitted) AS admitted, sum(retry) AS retries,
        count(*) FILTER (WHERE stall='repeated') AS repeated, count(*) FILTER (WHERE stall='failed') AS failed,
        sum(pages) AS pages, sum(bytes) AS bytes, sum(withinRun) AS withinRunBytes, sum(priorRun) AS priorRunBytes,
        sum(crossPipeline) AS crossPipelineBytes, sum(clipped) AS clippedPages, sum(scanned) AS count,
        sum(segments) AS segments, sum(messages) AS messages, sum(selected) AS selectedMessages, sum(duration) AS durationMs,
        sum(overview) AS overviewBytes, sum(stale) AS staleTopics FROM automation_check WHERE feature=? AND at>=? AND at<?
        GROUP BY cause,stop,admittedFlag,retryFlag`).all(feature, from, asOf)
      const stats: AutomationEfficiency = { since: new Date(this.since).toISOString(), partial: from < this.since || this.gap,
        checks: 0, admitted: 0, retries: 0, staleTopics: 0, triggers: {}, stops: {}, stalls: { repeated: 0, failed: 0 }, reads: reads(), scans: { count: 0, ...scan() } }
      if (feature === LEARNING_AUTOMATIONS.reflector.id) {
        stats.scansByKind = { empty: breakdown(), fresh: breakdown(), retry: breakdown(), other: breakdown() }
        const hints = this.db.prepare(`SELECT min(at) AS first, count(*) AS n, sum(hits) AS hits, sum(rechecks) AS rechecks
          FROM automation_scan_hints WHERE feature=? AND at>=? AND at<?`).get(feature, from, asOf)!
        if (hints.n) stats.scanHints = { since: new Date(Number(hints.first)).toISOString(), count: Number(hints.n),
          cacheHits: Number(hints.hits), rechecks: Number(hints.rechecks) }
      }
      for (const row of rows) {
        const trigger = String(row.cause) as AutomationTrigger, stop = String(row.stop) as AutomationStop
        if (!['manual','poll','delta','full'].includes(trigger) || !['completed','partial','blocked','draft_only','failed','cancelled','timeout','empty','missing_receipt','unfinished'].includes(stop)) return
        const checks = Number(row.checks)
        stats.triggers[trigger] = (stats.triggers[trigger] ?? 0) + checks
        stats.stops[stop] = (stats.stops[stop] ?? 0) + checks
        stats.checks += checks
        stats.admitted += Number(row.admitted)
        stats.retries += Number(row.retries)
        stats.staleTopics += Number(row.staleTopics)
        if (stats.scansByKind && Number(row.count)) {
          const kind = stop === 'empty' ? 'empty' : row.retryFlag ? 'retry' : row.admittedFlag ? 'fresh' : 'other'
          const bucket = stats.scansByKind[kind]
          bucket.count += Number(row.count)
          bucket.segments += Number(row.segments)
          bucket.messages += Number(row.messages)
          bucket.selectedMessages += Number(row.selectedMessages)
          bucket.durationMs += Number(row.durationMs)
          bucket.overviewBytes += Number(row.overviewBytes)
          bucket.readBytes += Number(row.bytes)
          bucket.priorRunBytes += Number(row.priorRunBytes)
        }
        for (const group of [stats.stalls, stats.reads, stats.scans]) {
          for (const key of Object.keys(group)) if (key !== 'unseenBytes') (group as Record<string, number>)[key] += Number(row[key])
        }
      }
      const r = stats.reads
      r.unseenBytes = r.bytes - r.withinRunBytes - r.priorRunBytes - r.crossPipelineBytes
      return stats
    } catch { return undefined }
  }
}

/** Wrap the private ledger only, never the separate channel learning domain. */
export async function observeLearning(index: AutomationEfficiencyIndex, runtime: LearningRuntime,
  [pipeline, signal, job, accepted, dispatcher, manual]: Parameters<LearningRuntime['run']>, overviews?: ReflectionOverviewCache) {
  const check = index.begin(LEARNING_AUTOMATIONS[pipeline].id, manual ? 'manual' : 'poll')
  const previous = runtime.lastSourceScan
  let session: string | undefined, stop: AutomationStop = 'failed'
  try {
    const result = await runtime.run(pipeline, signal, job, id => {
      session = id
      const batch = runtime.ledger.batchFor(id)
      check.admit(id, (batch?.attempts.length ?? 0) > 1)
      if (batch?.pipeline === 'reflector') overviews?.open(id, batch.sources)
      accepted?.(id)
    }, dispatcher, manual, check.onStall)
    stop = result === false ? 'empty' : 'completed'
    return result
  } catch (error) {
    const status = session && runtime.ledger.outcome(session)?.status
    if (signal.aborted) stop = signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
    else if (status === 'partial' || status === 'blocked' || status === 'draft_only') stop = status
    else if (error instanceof Error && /^(No learning_result receipt|missing_receipt:|no_progress:(failed|repeated): no accepted)/.test(error.message)) stop = 'missing_receipt'
    else if (error instanceof Error && (error.name === 'TimeoutError' || /^(Automation timed out|TimeoutError:|The operation was aborted due to timeout)/.test(error.message))) stop = 'timeout'
    throw error
  } finally {
    if (session) overviews?.close(session)
    check.finish(stop, pipeline === 'reflector' && previous !== runtime.lastSourceScan ? runtime.lastSourceScan : undefined)
  }
}
