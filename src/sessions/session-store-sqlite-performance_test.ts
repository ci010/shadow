import { deepEqual, equal, notEqual, ok, rejects, throws } from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { SqliteLogWriter } from './sqlite-log.ts'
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

test('SQLite V2 rejects existing legacy tables and unknown versions without changing any rows or journal mode', () =>
  withTempWorkspace(async dir => {
    const db = new DatabaseSync(join(dir, 'sessions.db'))
    try {
      db.exec(`
        CREATE TABLE session_logs (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, data TEXT NOT NULL);
        INSERT INTO session_logs VALUES (51, 'a', '{"old":true}');
      `)
    } finally { db.close() }
    const file = join(dir, 'sessions.db')
    for (const version of [0, 9, 2]) {
      const legacy = new DatabaseSync(file)
      legacy.exec('PRAGMA user_version=' + version)
      legacy.close()
      const before = await readFile(file)
      for (const readOnly of [true, false]) {
        throws(() => new SqliteSessionStore(dir, { readOnly }), /Unsupported sessions.db schema|no such table/)
        deepEqual(await readFile(file), before)
      }
    }
  }))

test('SQLite V2 retains sequence order across existing logs, batches and partial writes', () =>
  withTempWorkspace(async dir => {
    const original = new SqliteSessionStore(dir)
    try { await original.createSessionLog('a', [{ old: true }]) } finally { original.close() }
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
      equal(await reader.liveLogStamp('b'), '69')
      equal(await reader.liveLogStamp('a'), '168')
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
    const writer = new SqliteLogWriter(db)
    for (const data of ['{"a":1}', '{', '{"b":2}']) writer.insert(writer.segment('broken'), data, {})
    writer.insert(writer.segment('shape'), '[]', {})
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

test('A segment dictionary row and raw log batch commit or roll back together; deleting and reusing the ID cannot revive old stamps', () =>
  withStore(async (store, db) => {
    equal(db.prepare('PRAGMA user_version').get()?.user_version, 2)
    const id = 'channel-inbox_long-' + 'a'.repeat(64) + '-0'
    const rows = Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `${i}`, channel_input_id: i === 2 ? 'two' : undefined }))
    db.exec(`CREATE TRIGGER reject_last BEFORE INSERT ON session_logs WHEN NEW.receipt='fail' BEGIN SELECT RAISE(ABORT, 'reject last'); END`)
    await rejects(store.createSessionLog(id, [...rows, { channel_input_id: 'fail' }]), /reject last/)
    const count = () => db.prepare('SELECT COUNT(*) n FROM session_segments').get()?.n
    equal(count(), 0)
    await store.createSessionLog(id, rows)
    equal(count(), 1)
    equal(db.prepare('SELECT COUNT(receipt) n FROM session_logs').get()?.n, 1)
    equal(db.prepare('SELECT data FROM session_logs WHERE receipt=?').get('two')?.data, JSON.stringify(rows[2]))
    equal(await store.liveLogStamp(id), '40')
    await store.deleteSessionLog(id)
    equal(count(), 0)
    equal(db.prepare('SELECT COUNT(*) n FROM session_logs').get()?.n, 0)
    equal(await store.liveLogStamp(id), undefined)
    await store.createSessionLog(id, [{ fresh: true }])
    equal(await store.liveLogStamp(id), '41')
    deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  }))

test('SQLite display versions preserve only local append prefixes and invalidate on external edits', () =>
  withStore(async (store, db) => {
    equal(await store.displayLogVersion('a'), undefined)
    new SqliteLogWriter(db).segment('a')
    equal(await store.displayLogVersion('a'), undefined)
    await store.createSessionLog('a', [{ n: 1 }])
    const initial = (await store.displayLogVersion('a'))!
    await store.createSessionLog('b', [{ n: 2 }])
    deepEqual(await store.displayLogVersion('a'), initial)
    await store.appendRawEvents('a', [{ n: 3 }])
    const appended = (await store.displayLogVersion('a'))!
    equal(appended.lineage, initial.lineage)
    notEqual(appended.stamp, initial.stamp)

    db.exec(`UPDATE session_logs SET data = '{"n":4}' WHERE seq = 1`)
    const edited = (await store.displayLogVersion('a'))!
    equal(await store.liveLogStamp('a'), '3')
    notEqual(edited.lineage, appended.lineage)
    notEqual(edited.stamp, appended.stamp)
    await store.deleteSessionLog('a')
    equal(await store.displayLogVersion('a'), undefined)
    await store.createSessionLog('a', [{ n: 4 }])
    const recreated = (await store.displayLogVersion('a'))!
    notEqual(recreated.lineage, edited.lineage)
    notEqual(recreated.stamp, edited.stamp)
  }))

test('SQLite positions are exclusive raw sequences, skipping other logs and malformed rows but not callback errors', () =>
  withStore(async (store, db) => {
    await store.createSessionLog('a', [{ n: 1 }])
    await store.createSessionLog('b', [{ n: 2 }])
    const writer = new SqliteLogWriter(db)
    writer.insert(writer.segment('a'), '{', {})
    await store.appendRawEvents('a', [{ n: 4 }, { n: 5 }])
    const seen: number[] = []
    const position = (seq: number) => { seen.push(seq) }
    for await (const { n } of store.readSessionLog('a', { after: 1, position })) equal(seen.at(-1), n)
    deepEqual(seen, [4, 5])
    const strict = (after: number) => Array.fromAsync(store.readSessionLog('a', { after, strict: true }))
    await rejects(strict(1), SyntaxError)
    deepEqual(await strict(4), [{ n: 5 }])
    deepEqual(await strict(5), [])
    const error = new Error('position failed')
    await rejects(Array.fromAsync(store.readSessionLog('a', { position() { throw error } })), cause => cause === error)
    equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0)
  }))

test('SQLite full reads retain explicit zero keys and advance past an entire malformed page', () =>
  withStore(async (store, db) => {
    const writer = new SqliteLogWriter(db)
    const id = writer.segment('a')
    db.prepare(`INSERT INTO session_logs(seq, segment_id, data) VALUES(0, ?, '{"start":true}')`).run(id)
    db.exec('BEGIN')
    for (let n = 0; n < 512; n++) writer.insert(id, '{', {})
    db.exec('COMMIT')
    writer.insert(id, '{"end":true}', {})
    const positions: number[] = []
    const scan = store.readSessionLog('a', { position: seq => positions.push(seq) })
    deepEqual(await Array.fromAsync(scan), [{ start: true }, { end: true }])
    deepEqual(positions, [0, 513])
    await rejects(Array.fromAsync(store.readSessionLog('a', { after: NaN })), RangeError)
  }))

test('SQLite default scans yield between pages, release WAL readers and stop at the starting tail', () =>
  withStore(async (store, db) => {
    const rows = Array.from({ length: 800 }, (_, n) => ({ n }))
    await store.createSessionLog('a', rows)
    let tick!: Promise<number>
    const seen = []
    for await (const row of store.readSessionLog('a')) {
      seen.push(row)
      if (seen.length === 1) tick = setImmediate().then(() => seen.length)
      if (seen.length === 300) {
        await store.appendRawEvents('a', [{ n: 800 }])
        equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0)
      }
    }
    ok(await tick <= 256)
    deepEqual(seen, rows)
    deepEqual(await Array.fromAsync(store.readSessionLog('a', { after: 800 })), [{ n: 800 }])
  }))

test('SQLite scans never cross into a replacement segment even when its dictionary id is reused', () =>
  withStore(async store => {
    const rows = Array.from({ length: 600 }, (_, n) => ({ n }))
    await store.createSessionLog('a', rows)
    const strict = store.readSessionLog('a', { strict: true })[Symbol.asyncIterator]()
    deepEqual((await strict.next()).value, rows[0])
    let count = 0
    for await (const row of store.readSessionLog('a')) {
      deepEqual(row, rows[count++])
      if (count === 1) {
        await store.deleteSessionLog('a')
        await store.createSessionLog('a', [{ replacement: true }])
      }
    }
    ok(count <= 256)
    await rejects(async () => { while (!(await strict.next()).done) {} }, /disappeared/)
    deepEqual(await Array.fromAsync(store.readSessionLog('a')), [{ replacement: true }])
  }))

test('SQLite oversized rows close the cursor and yield without prefetching a full row-count page', () =>
  withStore(async (store, db) => {
    const large = { text: '中'.repeat(300_000) }
    await store.createSessionLog('a', [large, { end: true }])
    const scan = store.readSessionLog('a')[Symbol.asyncIterator]()
    deepEqual((await scan.next()).value, large)
    equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0)
    let tick = false
    const turn = setImmediate().then(() => { tick = true })
    deepEqual((await scan.next()).value, { end: true })
    ok(tick)
    await turn
    await scan.return!()
  }))
