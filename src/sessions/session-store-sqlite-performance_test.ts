import { deepEqual, equal, rejects } from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

function withStore(run: (store: SqliteSessionStore, db: DatabaseSync) => Promise<void>) {
  return withTempWorkspace(async dir => {
    const store = new SqliteSessionStore(dir)
    const db = new DatabaseSync(join(dir, 'sessions.db'))
    try { await run(store, db) } finally { db.close(); store.close() }
  })
}

test('SQLite retains sequence order across old logs, batches and partial writes', () =>
  withTempWorkspace(async dir => {
    const db = new DatabaseSync(join(dir, 'sessions.db'))
    try {
      db.exec(`
        CREATE TABLE session_logs (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, data TEXT NOT NULL);
        INSERT INTO session_logs VALUES (51, 'a', '{"old":true}');
      `)
    } finally { db.close() }
    const events = Array.from({ length: 67 }, (_, i) => ({ i, text: i === 23 ? '中'.repeat(4096) : 'small' }))
    const messages = Array.from({ length: 32 }, (_, i) => ({ role: 'user', content: String(i), timestamp: '2026-01-01T00:00:00Z' }))
    const writer = new SqliteSessionStore(dir)
    try {
      await writer.createSessionLog('a', events)
      await writer.appendRawEvents('b', [{ other: true }])
      await writer.appendMessages('a', messages)
      await writer.appendRawEvents('a', events)
    } finally { writer.close() }
    const reader = new SqliteSessionStore(dir, { readOnly: true })
    try {
      equal(await reader.liveLogStamp('b'), '119')
      equal(await reader.liveLogStamp('a'), '218')
      deepEqual(await Array.fromAsync(reader.readSessionLog('a', { strict: true })), [{ old: true }, ...events, ...messages, ...events])
    } finally { reader.close() }
  }))

test('SQLite failure after a full batch rolls back the entire call and its sequence', () =>
  withStore(async (store, db) => {
    await store.createSessionLog('a', [{ before: true }])
    db.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON session_logs
      WHEN NEW.data = '{"i":42}' BEGIN SELECT RAISE(ABORT, 'reject event'); END`)
    await rejects(store.appendRawEvents('a', Array.from({ length: 64 }, (_, i) => ({ i }))), /reject event/)
    deepEqual(await Array.fromAsync(store.readSessionLog('a')), [{ before: true }])
    await store.appendRawEvents('a', [{ after: true }])
    equal(await store.liveLogStamp('a'), '2')
  }))

test('SQLite interleaved log readers keep independent cursors on early return', () =>
  withStore(async store => {
    const rows = [{ i: 1 }, { i: 2 }, { i: 3 }]
    await store.createSessionLog('a', rows)
    const a = store.readSessionLog('a')[Symbol.asyncIterator]()
    const b = store.readSessionLog('a')[Symbol.asyncIterator]()
    deepEqual((await a.next()).value, rows[0])
    deepEqual((await b.next()).value, rows[0])
    deepEqual((await a.next()).value, rows[1])
    await a.return!()
    deepEqual((await b.next()).value, rows[1])
    deepEqual((await b.next()).value, rows[2])
    equal((await b.next()).done, true)
  }))

test('SQLite tolerant reads skip malformed JSON only; strict reads reject invalid and missing logs', () =>
  withStore(async (store, db) => {
    const insert = db.prepare('INSERT INTO session_logs (session_id, data) VALUES (?, ?)')
    for (const data of ['{"a":1}', '{', '{"b":2}']) insert.run('broken', data)
    insert.run('shape', '[]')
    deepEqual(await Array.fromAsync(store.readSessionLog('broken')), [{ a: 1 }, { b: 2 }])
    deepEqual(await Array.fromAsync(store.readSessionLog('shape')), [[]])
    const strict = (id: string) => Array.fromAsync(store.readSessionLog(id, { strict: true }))
    await rejects(strict('broken'), SyntaxError)
    await rejects(strict('shape'), /Invalid session log record/)
    await rejects(strict('missing'), /Missing or empty session log/)
  }))

test('SQLite bulk reads preserve unknown metadata but discard stale extras on refresh', () =>
  withStore(async (store, db) => {
    const id = 'web:metadata'
    await store.saveState(id, { sessionId: id, segmentIndex: 0 })
    const replace = db.prepare('UPDATE session_states SET prototype = ? WHERE key = ?')
    const read = db.prepare('SELECT prototype FROM session_states WHERE key = ?')
    const metadata = { ownershipVersion: 2, future: { nested: [1, 2] }, ['__proto__']: 'data' }
    replace.run(JSON.stringify({ version: 1, metadata }), id)
    await store.saveState(id, (await store.listAllStates())[id]!)
    deepEqual(JSON.parse(String(read.get(id)!.prototype)).metadata, metadata)
    replace.run(JSON.stringify({ version: 1, metadata: { ownershipVersion: 2 } }), id)
    await store.saveState(id, (await store.listAllStates())[id]!)
    deepEqual(JSON.parse(String(read.get(id)!.prototype)).metadata, { ownershipVersion: 2 })
  }))
