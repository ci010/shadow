import { DatabaseSync } from 'node:sqlite'
import { parseFinalReplyTimes, type SessionState } from './session-store.ts'

/** One shared Web owner per Project. Keep this independent of live session
 * snapshots, archive movement, and the JSONL/SQLite session storage choice. */
export class SessionReadThrough {
  private readonly db: DatabaseSync

  constructor(filename: string, private readonly changed: (sessionId: string) => void) {
    this.db = new DatabaseSync(filename)
    try {
      this.db.exec(`PRAGMA busy_timeout=1000;
        CREATE TABLE IF NOT EXISTS web_read_through (
          session_id TEXT PRIMARY KEY, read_through TEXT NOT NULL
        ) STRICT`)
    } catch (error) { this.db.close(); throw error }
  }

  private cache?: { version: number; values: ReadonlyMap<string, string> }

  snapshot(): ReadonlyMap<string, string> {
    // Frequent summary projections need neither N+1 queries nor a table scan.
    // data_version detects other connections; our own writes invalidate below.
    const version = Number(this.db.prepare('PRAGMA data_version').get()!.data_version)
    if (this.cache?.version !== version) {
      const rows = this.db.prepare('SELECT session_id, read_through FROM web_read_through').all()
      this.cache = { version, values: new Map(rows.map(row => [String(row.session_id), String(row.read_through)])) }
    }
    return this.cache.values
  }

  advance(state: Pick<SessionState, 'sessionId' | 'finalReplyTimes' | 'automation' | 'mode' | 'parentSessionId'
    | 'statePersistence' | 'automationCallerSettled' | 'executionStatus'>, at: string): string | undefined {
    // Each fresh run has its own logical ID. Only the published result is a
    // receipt target; a failure or timeout need not have an assistant reply.
    const run = state.automation
    if (run) {
      if (run.contextMode !== 'fresh' || state.mode !== 'task' || state.parentSessionId || run.config?.source !== 'cron'
        || (state.statePersistence && !state.automationCallerSettled)
        || !(state.executionStatus === 'completed' || state.executionStatus === 'failed'
          || (state.executionStatus === 'cancelled' && run.attentionFailure === 'timeout'))) return undefined
    }
    // Fixed-width UTC timestamps sort chronologically. Never trust client clocks.
    if (!parseFinalReplyTimes(run ? [run.attentionAt] : state.finalReplyTimes)?.includes(at)) return undefined
    const result = this.db.prepare(`INSERT INTO web_read_through VALUES (?, ?)
      ON CONFLICT(session_id) DO UPDATE SET read_through = excluded.read_through
      WHERE excluded.read_through > web_read_through.read_through`).run(state.sessionId, at)
    if (result.changes) {
      this.cache = undefined
      this.changed(state.sessionId)
      return at
    }
    return String(this.db.prepare('SELECT read_through FROM web_read_through WHERE session_id = ?').get(state.sessionId)!.read_through)
  }

  close(): void { if (this.db.isOpen) this.db.close() }
}
