import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { RecallOrigin } from '../../sessions/recall-origin.ts'

const DAY = 86_400_000, WEEK = 7 * DAY, RETENTION = 65 * DAY
const MAX_CHANGES = 10_000, MAX_TARGETS = 512, MAX_READS = 50_000, DAILY_LIMIT = 4096
const revision = /^[0-9a-f]{64}$/
const eligible = (path: string) => path.length <= 256 &&
  /^(?:memory\/(?:topics|concepts|tools|decisions)\/[a-z0-9]+(?:-[a-z0-9]+)*\.md|skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/SKILL\.md)$/.test(path)
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

type Change = {
  at: number; path: string; revision: string; bodyRevision?: string; previousRevision: string
  sessionId: string; sourceSessions?: readonly string[]
}
const valid = (c: Change) => Number.isSafeInteger(c.at) && eligible(c.path) && revision.test(c.revision)

// Keep the original writer/date, but verify the next change against the last
// package revision in the run. Never mutate the package audit receipts.
function bodyChanges(group: Change[], prior?: Change) {
  const runs: { anchor: Change; last: Change }[] = []
  if (prior) runs.push({ anchor: prior, last: prior })
  for (const c of group.sort((a, b) => a.at - b.at)) {
    const run = runs.at(-1)
    if (run && (run.last.revision === c.revision || (c.path.startsWith('skills/') && c.bodyRevision &&
      revision.test(c.bodyRevision) && run.last.bodyRevision === c.bodyRevision))) {
      run.last = c
    } else runs.push({ anchor: c, last: c })
  }
  if (prior) runs.shift()
  return runs
}

function metrics() {
  return {
    changes: 0, rewrites: 0, replaced: 0, replacedWithoutObservedCrossRead: 0,
    crossSessionOpens: 0, sameSessionOpens: 0, changesWithCrossRead: 0,
    distinctCrossSessions: 0, firstCrossReadMs: null as number | null,
    coverageGaps: 0, immature7d: 0, censored7d: 0, incomplete7d: 0, mature7d: 0, withCrossRead7d: 0,
  }
}
const method = [
  'Supplied versioned body changes in [from,asOf); consecutive identical Skill bodies keep the original anchor, including before from when supplied.',
  'Exact body conversation opens strictly after write and before next observed body change or asOf.',
  'Writer and listed source sessions count as same. Cross sessions distinct per scope; firstCrossReadMs is minimum observed delay. Rewrites are further in-window writes to a path.',
  'Coverage gaps count changes with known incomplete observation; opens are lower bounds. Replacement without observed cross-read requires coverage, not proof of disuse.',
  '7d: younger changes immature; older changes replaced before day 7 censored; gaps incomplete. Only mature7d is denominator for withCrossRead7d (delay < 7 days).',
  'Partial if capped; not evidence of use or outcome. Untracked edits, missing inputs and uninstrumented reads cannot be ruled out.',
].join(' ')

/** Project-owned stats connection. Never consult live files or replay session contents. */
export class AuditValue {
  private salt = ''
  private since: number | null = null
  private gaps = new Set<number>()
  private insert?: StatementSync
  constructor(private db: DatabaseSync, private now = Date.now) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS audit_value_start(id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER, salt TEXT);
        CREATE TABLE IF NOT EXISTS audit_value_gap(day INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS audit_value_open(day INTEGER, seq INTEGER, at INTEGER, fingerprint TEXT, reader TEXT,
          PRIMARY KEY(day,seq)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS audit_value_match ON audit_value_open(fingerprint,at,reader);
        CREATE INDEX IF NOT EXISTS audit_value_age ON audit_value_open(at);`)
      const at = now()
      db.prepare('INSERT OR IGNORE INTO audit_value_start VALUES(1,?,?)').run(at, randomBytes(32).toString('hex'))
      const row = db.prepare('SELECT at,salt FROM audit_value_start WHERE id=1').get()!
      this.salt = String(row.salt)
      this.prune(at)
      for (const gap of db.prepare('SELECT day FROM audit_value_gap').all()) this.gaps.add(Number(gap.day))
      this.insert = db.prepare(`INSERT INTO audit_value_open
        SELECT ?,n,?,?,? FROM (SELECT coalesce((SELECT seq FROM audit_value_open WHERE day=? ORDER BY seq DESC LIMIT 1),0)+1 AS n)
        WHERE n<=${DAILY_LIMIT}`)
      this.since = Number(row.at)
    } catch { /* Optional stats must not block Project startup. */ }
  }
  private prune(at: number) {
    const cutoff = at - RETENTION, day = Math.floor(cutoff / DAY)
    this.db.prepare('DELETE FROM audit_value_open WHERE at<?').run(cutoff)
    this.db.prepare('DELETE FROM audit_value_gap WHERE day<?').run(day)
    for (const d of this.gaps) if (d < day) this.gaps.delete(d)
  }
  private reader(id: string) { return hash(`${this.salt}:session:${id}`) }
  private fingerprint(path: string, digest: string) { return hash(`${this.salt}:${path}:${digest}`) }

  record(path: string, body: string, origin: RecallOrigin, sessionId: string): void {
    if (origin !== 'conversation' || !eligible(path) || !this.insert) return
    const at = this.now(), day = Math.floor(at / DAY)
    try {
      this.prune(at)
      if (sessionId && sessionId.length <= 8000 && body.length <= 2_000_000 &&
        this.insert.run(day, at, this.fingerprint(path, hash(body)), this.reader(sessionId), day).changes) return
    } catch { /* Mark a conservative UTC-day gap even if the database is unavailable. */ }
    if (!this.gaps.has(day)) {
      this.gaps.add(day)
      try { this.db.prepare('INSERT OR IGNORE INTO audit_value_gap VALUES(?)').run(day) } catch { /* in memory only */ }
    }
  }

  report(changes: readonly Change[], from: number, asOf: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const now = this.now()
    const recent = this.cohort(changes, from, asOf, asOf, now, signal)
    const prior = this.cohort(changes, from - WEEK, asOf - WEEK, asOf, now, signal).summary
    const followUp7d = {
      from: from - WEEK, until: asOf - WEEK, changes: prior.changes,
      denominator: prior.mature7d, numerator: prior.withCrossRead7d,
      unevaluable: prior.censored7d + prior.incomplete7d, replacedEarly: prior.censored7d,
      incomplete: prior.incomplete7d, truncated: prior.truncated,
      method: 'Independent body-change cohort [from-7d,asOf-7d) relative to main window, not additive. Denominator: full first 7 days observed without replacement during those days; boundaries checked through asOf. Numerator: at least one cross-session conversation open of the exact body at delay (0,7d). Early replacement or gaps are unevaluable. Counts partial if truncated.',
    }
    return { summary: { ...recent.summary, followUp7d }, targets: recent.targets }
  }

  private cohort(changes: readonly Change[], from: number, until: number, asOf: number, now: number, signal?: AbortSignal) {
    let query: StatementSync | undefined
    if (this.since !== null) {
      try {
        query = this.db.prepare(`SELECT at,reader FROM audit_value_open WHERE fingerprint=? AND at>=? AND at<? ORDER BY at LIMIT ?`)
      } catch { /* unavailable */ }
    }
    const summary = {
      ...metrics(), method, from, asOf, coverageFrom: query ? Math.max(this.since!, now - RETENTION) : null,
      truncated: false, targets: 0,
      application: 'unknown', success: 'unknown', userConfirmation: 'unknown',
    }
    const targets: (ReturnType<typeof metrics> & { path: string })[] = []
    let inWindow = 0
    const groups = new Map<string, Change[]>()
    for (const c of changes) {
      signal?.throwIfAborted()
      if (c.at < from || c.at >= until || !valid(c) || c.revision === c.previousRevision) continue
      // Don't accept a prefix with unknown later replacement boundaries.
      if (++inWindow > MAX_CHANGES) {
        summary.truncated = true
        return { summary, targets }
      }
      let group = groups.get(c.path)
      if (!group) {
        if (groups.size >= MAX_TARGETS) { summary.truncated = true; continue }
        groups.set(c.path, group = [])
      }
      group.push(c)
    }
    if (!groups.size) return { summary, targets }
    // For selected paths only, retain one preceding Skill observation and
    // look past the cohort end for real replacements during follow-up.
    const before = new Map<string, Change>()
    let boundaries = 0
    for (const c of changes) {
      signal?.throwIfAborted()
      const group = groups.get(c.path)
      if (!group || c.at >= asOf || !valid(c)) continue
      if (c.at < from && c.path.startsWith('skills/')) {
        const previous = before.get(c.path)
        if (!previous || previous.at <= c.at) before.set(c.path, c)
      } else if (c.at >= until && c.revision !== c.previousRevision) {
        if (++boundaries > MAX_CHANGES) {
          summary.truncated = true
          return { summary, targets }
        }
        group.push(c)
      }
    }
    let remaining = MAX_READS, sessionChars = 16_000_000
    const readers = new Set<string>()
    for (const [path, group] of groups) {
      const target = { path, ...metrics() }, local = new Set<string>()
      const ordered = bodyChanges(group, before.get(path))
      if (!ordered.length || ordered[0].anchor.at >= until) continue
      for (const [i, { anchor: c, last }] of ordered.entries()) {
        signal?.throwIfAborted()
        if (c.at >= until) break
        const limit = until === asOf ? asOf : c.at + WEEK
        const following = ordered[i + 1]?.anchor
        const next = following && following.at < limit ? following : undefined
        const end = next?.at ?? limit
        const digest = path.startsWith('skills/') ? c.bodyRevision : c.revision
        const sources = c.sourceSessions ?? []
        let gap = !query || !digest || !revision.test(digest) || !c.sessionId || c.sessionId.length > 8000 ||
          sources.length > 64 || sources.some(id => !id || id.length > 8000) ||
          next?.at === c.at || ordered[i - 1]?.anchor.at === c.at || (!!next && next.previousRevision !== last.revision)
        if (!gap) {
          sessionChars -= sources.reduce((n, id) => n + id.length, c.sessionId.length)
          if (sessionChars < 0) summary.truncated = gap = true
        }
        let same = 0, cross = 0, delay: number | null = null
        if (!gap) {
          const excluded = new Set([c.sessionId, ...sources].map(id => this.reader(id)))
          try {
            const start = Math.max(c.at + 1, summary.coverageFrom!)
            for (const row of query!.iterate(this.fingerprint(path, digest!), start, end, remaining + 1)) {
              signal?.throwIfAborted()
              if (!remaining) { summary.truncated = gap = true; break }
              remaining--
              const reader = String(row.reader)
              if (excluded.has(reader)) { same++; continue }
              local.add(reader); readers.add(reader); cross++
              delay ??= Number(row.at) - c.at
            }
          } catch { signal?.throwIfAborted(); gap = true }
        }
        const incomplete = (until: number) => gap || c.at < summary.coverageFrom! || until > now ||
          [...this.gaps].some(day => day * DAY < until && (day + 1) * DAY > c.at)
        const partial = incomplete(end)
        for (const m of [summary, target]) {
          m.changes++
          if (i) m.rewrites++
          if (partial) m.coverageGaps++
          if (next) {
            m.replaced++
            if (!partial && !cross) m.replacedWithoutObservedCrossRead++
          }
          m.sameSessionOpens += same
          m.crossSessionOpens += cross
          if (delay !== null) {
            m.changesWithCrossRead++
            m.firstCrossReadMs = Math.min(m.firstCrossReadMs ?? delay, delay)
          }
          if (asOf < c.at + WEEK) m.immature7d++
          else if (end < c.at + WEEK) m.censored7d++
          else if (incomplete(c.at + WEEK)) m.incomplete7d++
          else {
            m.mature7d++
            if (delay !== null && delay < WEEK) m.withCrossRead7d++
          }
        }
      }
      target.distinctCrossSessions = local.size
      targets.push(target)
    }
    summary.targets = targets.length
    summary.distinctCrossSessions = readers.size
    return { summary, targets }
  }
}
