import type { DatabaseSync } from 'node:sqlite'
import type { ScheduleActivity } from './profile-contract.ts'

export type HandlerResult = 'returned' | 'delivered' | 'buffered' | 'failed' | 'cancelled'
const retention = 31 * 86_400_000

/** Project-local supplementary counters. A rebuilt stats index starts a new observation window.
 * Do not infer older attempts from a bounded Workflow history or from user conversation usage. */
export class ScheduleActivityIndex {
  private since: number
  private nextPrune = 0
  private gap = false

  constructor(private db: DatabaseSync, private now: () => number = Date.now) {
    this.since = now()
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS schedule_observation (id INTEGER PRIMARY KEY CHECK(id=1), since INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS schedule_attempt (feature TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS schedule_attempt_window ON schedule_attempt(feature,at);
        CREATE INDEX IF NOT EXISTS schedule_attempt_retention ON schedule_attempt(at);`)
      if (!db.prepare('PRAGMA table_info(schedule_attempt)').all().some(row => row.name === 'cause')) {
        db.exec('ALTER TABLE schedule_attempt ADD COLUMN cause TEXT')
      }
      db.prepare('INSERT OR IGNORE INTO schedule_observation VALUES(1,?)').run(this.since)
      this.since = Number(db.prepare('SELECT since FROM schedule_observation WHERE id=1').get()!.since)
    } catch { this.gap = true }
  }

  record(feature: string, result: HandlerResult, trigger?: 'event' | 'fallback' | 'startup'): void {
    const at = this.now()
    try {
      if (this.gap) {
        this.since = at
        this.db.prepare('INSERT OR REPLACE INTO schedule_observation VALUES(1,?)').run(at)
        this.gap = false
      }
      if (at >= this.nextPrune) {
        this.db.prepare('DELETE FROM schedule_attempt WHERE at < ?').run(at - retention)
        this.nextPrune = at + 3_600_000
      }
      this.db.prepare('INSERT INTO schedule_attempt(feature,at,result,cause) VALUES(?,?,?,?)').run(feature, at, result, trigger ?? null)
    } catch {
      // Observation must not turn a successful action into a retry or mask a failure.
      if (!this.gap) console.warn('[cron] Schedule statistics unavailable; observation window incomplete')
      this.gap = true
    }
  }

  summary(feature: string, from: number, asOf: number): ScheduleActivity | undefined {
    try {
      const row = this.db.prepare(`SELECT count(*) AS attempts, max(at) AS last,
        count(*) FILTER (WHERE cause='event') AS event, count(*) FILTER (WHERE cause='fallback') AS fallback,
        count(*) FILTER (WHERE cause='startup') AS startup,
        count(*) FILTER (WHERE result='failed') AS failed, count(*) FILTER (WHERE result='cancelled') AS cancelled,
        count(*) FILTER (WHERE result='delivered') AS delivered, count(*) FILTER (WHERE result='buffered') AS buffered
        FROM schedule_attempt WHERE feature=? AND at>=? AND at<?`).get(feature, from, asOf)!
      const attempts = Number(row.attempts), failed = Number(row.failed), cancelled = Number(row.cancelled)
      const event = Number(row.event), fallback = Number(row.fallback), startup = Number(row.startup)
      const classified = event + fallback + startup
      return {
        ...(classified && { triggers: { event, fallback, startup, unclassified: attempts - classified } }),
        since: new Date(this.since).toISOString(), partial: this.gap || from < this.since,
        attempts, returned: attempts - failed - cancelled, failed, cancelled,
        delivered: Number(row.delivered), buffered: Number(row.buffered),
        ...(row.last !== null && { lastAt: new Date(Number(row.last)).toISOString() }),
      }
    } catch { return undefined }
  }
}
