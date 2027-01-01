import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../utils/sqlite.ts'

// The database version is independent of prototype.version and physicalIdVersion.
export const SESSION_SCHEMA_VERSION = 2
export const LOG_BY_PHYSICAL = 'segment_id = (SELECT id FROM session_segments WHERE physical_id = ?)'

const schema = `
  CREATE TABLE session_states (
    key TEXT PRIMARY KEY,
    segment_count INTEGER NOT NULL DEFAULT 0,
    last_activity_at TEXT,
    last_known_tokens INTEGER,
    prototype TEXT
  );
  CREATE TABLE session_segments (
    id INTEGER PRIMARY KEY,
    physical_id TEXT NOT NULL UNIQUE
  );
  CREATE TABLE session_logs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    segment_id INTEGER NOT NULL REFERENCES session_segments(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    receipt TEXT
  );
  -- seq aliases the rowid, already the final key of each secondary index.
  CREATE INDEX idx_logs_segment ON session_logs(segment_id);
  CREATE INDEX idx_channel_receipts ON session_logs(receipt, segment_id) WHERE receipt IS NOT NULL;
  PRAGMA user_version = ${SESSION_SCHEMA_VERSION};
`

export function assertSessionSchema(db: DatabaseSync): void {
  const version = db.prepare('PRAGMA user_version').get()!.user_version
  if (version !== SESSION_SCHEMA_VERSION) {
    throw new Error(`Unsupported sessions.db schema ${version}; expected ${SESSION_SCHEMA_VERSION}. Preserve the original and export JSONL to a new directory.`)
  }
  // Reject incomplete stores before switching journal mode or accepting writes.
  db.prepare('SELECT key, segment_count, last_activity_at, last_known_tokens, prototype FROM session_states LIMIT 0')
  db.prepare('SELECT id, physical_id FROM session_segments LIMIT 0')
  db.prepare('SELECT seq, segment_id, data, receipt FROM session_logs INDEXED BY idx_logs_segment LIMIT 0')
  db.prepare('SELECT segment_id FROM session_logs INDEXED BY idx_channel_receipts WHERE receipt IS NOT NULL LIMIT 0')
  const link = db.prepare('PRAGMA foreign_key_list(session_logs)').get()
  if (link?.table !== 'session_segments' || link.from !== 'segment_id' || link.to !== 'id' || link.on_delete !== 'CASCADE') {
    throw new Error('Invalid sessions.db segment ownership constraint')
  }
}

export function initializeSessionSchema(db: DatabaseSync, readOnly: boolean): void {
  if (!readOnly && db.prepare('PRAGMA user_version').get()!.user_version === 0 &&
    !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
    transaction(db, () => db.exec(schema))
  }
  assertSessionSchema(db)
  if (!readOnly) db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
}

const BATCH_ROWS = 16
const INSERT = 'INSERT INTO session_logs(segment_id, data, receipt) VALUES '
function receipt(record: object): string | null {
  const id = (record as { channel_input_id?: unknown }).channel_input_id
  return typeof id === 'string' ? id : null
}

/** Shared by normal appends and offline writers. Resolve once per segment/batch,
 * inside the caller's transaction. Never reuse a rowid after rollback or delete. */
export class SqliteLogWriter {
  private readonly lookup
  private readonly create
  private readonly single
  private readonly batch

  constructor(db: DatabaseSync) {
    this.lookup = db.prepare('SELECT id FROM session_segments WHERE physical_id = ?')
    this.create = db.prepare('INSERT INTO session_segments(physical_id) VALUES (?)')
    this.single = db.prepare(INSERT + '(?,?,?)')
    this.batch = db.prepare(INSERT + Array(BATCH_ROWS).fill('(?,?,?)').join(','))
  }

  segment(physicalId: string): number {
    return Number(this.lookup.get(physicalId)?.id ?? this.create.run(physicalId).lastInsertRowid)
  }

  /** The offline exporter supplies the exact JSON text and its decoded record. */
  insert(segmentId: number, data: string, record: object): void {
    this.single.run(segmentId, data, receipt(record))
  }

  append(physicalId: string, rows: readonly object[]): void {
    if (!rows.length) return
    const id = this.segment(physicalId)
    if (rows.length < BATCH_ROWS) {
      for (const row of rows) this.insert(id, JSON.stringify(row), row)
      return
    }
    // Only batch short rows. Flush in input order, including on transitions
    // between ordinary messages and large tool or media payloads.
    const params: Array<number | string | null> = []
    const flush = () => {
      for (let i = 0; i < params.length; i += 3) this.single.run(id, params[i + 1], params[i + 2])
      params.length = 0
    }
    for (const row of rows) {
      const data = JSON.stringify(row)
      if (data.length >= 512) {
        if (params.length) flush()
        this.insert(id, data, row)
      } else {
        params.push(id, data, receipt(row))
        if (params.length === 3 * BATCH_ROWS) {
          this.batch.run(...params)
          params.length = 0
        }
      }
    }
    if (params.length) flush()
  }
}
