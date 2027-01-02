import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { OtelStore } from '../src/otel/store.ts'
import { withTempWorkspace } from '../src/testing/workspace.ts'

function cli(source: string, out?: string, success = true) {
  const args = ['--import', 'tsx', 'scripts/compact-telemetry.ts', '--db', source]
  if (out) args.push('--out', out)
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30_000 })
  assert.doesNotMatch(stdout + stderr, /private-trace|private-body|private-schema/)
  assert.equal(status, success ? 0 : 1, stderr)
  if (!success) {
    assert.equal(stdout, '')
    assert.match(stderr, /Failed:/)
    return
  }
  if (out) assert.match(stderr, /Stop all writers BEFORE/)
  assert.deepEqual(JSON.parse(stdout), { mode: out ? 'snapshot' : 'estimate', spans: 1, logs: 1, traces: 1 })
}

test('online estimate and standalone compact snapshot include committed WAL rows only', async () => {
  await withTempWorkspace(async root => {
    const source = join(root, 'telemetry.db')
    const out = join(root, 'compact.db')
    new OtelStore(source).close()
    const db = new DatabaseSync(source)
    try {
      const now = Date.now()
      const old = now - 180 * 86_400_000
      db.exec(`
        PRAGMA wal_autocheckpoint = 0;
        INSERT INTO otel_spans(trace_id, span_id, name, start_time, end_time)
          VALUES ('private-trace', 'old', 'test', ${old}, ${old}), ('current', 'new', 'test', ${now}, ${now});
        INSERT INTO otel_session_span_index(trace_id, span_id, row_id, has_start_time, name)
          SELECT trace_id, span_id, id, 1, name FROM otel_spans;
        INSERT INTO otel_logs(time, body, trace_id) VALUES (${old}, 'private-body', 'private-trace');
        INSERT INTO otel_metrics(time, name) VALUES (${now}, 'committed');
        BEGIN IMMEDIATE;
        INSERT INTO otel_metrics(time, name) VALUES (${now}, 'not committed');
      `)
      const before = readFileSync(source)
      const wal = readFileSync(source + '-wal')
      cli(source)
      cli(source, out)
      assert.deepEqual(readFileSync(source), before)
      assert.deepEqual(readFileSync(source + '-wal'), wal)
      assert.equal(db.prepare('SELECT count(*) AS n FROM otel_spans').get()?.n, 2)
    } finally {
      db.close()
    }
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('compact') || name.startsWith('.compact-')), ['compact.db'])
    if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o077, 0)
    const copy = new DatabaseSync(out, { readOnly: true })
    try {
      assert.equal(copy.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
      assert.equal(copy.prepare('PRAGMA freelist_count').get()?.freelist_count, 0)
      assert.equal(copy.prepare('SELECT group_concat(name) AS names FROM otel_metrics').get()?.names, 'committed')
      assert.equal(copy.prepare('SELECT count(*) AS n FROM otel_logs').get()?.n, 0)
      for (const table of ['otel_spans', 'otel_session_span_index']) {
        assert.equal(copy.prepare(`SELECT group_concat(span_id) AS ids FROM ${table}`).get()?.ids, 'new')
      }
    } finally {
      copy.close()
    }
  })
})

test('rejects relative paths, existing destinations, links and orphan SQLite sidecars', async () => {
  await withTempWorkspace(async root => {
    const source = join(root, 'telemetry.db')
    new OtelStore(source).close()
    const before = readFileSync(source)
    cli('relative.db', undefined, false)
    cli(source, 'relative.db', false)
    cli(source, source, false)
    cli(source, source + '-journal', false)
    for (const suffix of ['', '-wal', '-journal', '-shm']) {
      const out = join(root, `out${suffix}.db`)
      writeFileSync(out + suffix, 'unchanged')
      cli(source, out, false)
      assert.equal(readFileSync(out + suffix, 'utf8'), 'unchanged')
      if (suffix) assert.equal(existsSync(out), false)
    }
    if (process.platform !== 'win32') {
      const dangling = join(root, 'dangling')
      symlinkSync(join(root, 'missing'), dangling)
      cli(source, dangling, false)
      assert.equal(existsSync(join(root, 'missing')), false)
      const alias = join(root, 'alias')
      symlinkSync(source, alias)
      cli(alias, undefined, false)
    }
    linkSync(source, join(root, 'linked'))
    cli(source, undefined, false)
    assert.deepEqual(readFileSync(source), before)
  })
})

test('rejects extra business tables, triggers and outdated layouts without leaking diagnostics', async () => {
  await withTempWorkspace(async root => {
    const source = join(root, 'telemetry.db')
    const out = join(root, 'out.db')
    new OtelStore(source).close()
    const db = new DatabaseSync(source)
    try {
      db.exec('CREATE TABLE "private-schema"(value TEXT)')
      cli(source, out, false)
      db.exec(`DROP TABLE "private-schema";
        CREATE TRIGGER unsafe AFTER DELETE ON otel_logs BEGIN SELECT RAISE(ABORT, 'private-body'); END`)
      cli(source, undefined, false)
      db.exec('DROP TRIGGER unsafe; DROP TABLE otel_session_span_index')
      cli(source, out, false)
      assert.equal(existsSync(out), false)
    } finally {
      db.close()
    }
  })
})

test('failed snapshot integrity check leaves no output or staging files', async () => {
  await withTempWorkspace(async root => {
    const source = join(root, 'telemetry.db')
    new OtelStore(source).close()
    const db = new DatabaseSync(source)
    try {
      db.exec(`
        PRAGMA journal_mode = DELETE;
        DROP TABLE otel_metrics;
        CREATE TABLE otel_metrics(id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER CHECK(time > 0),
          name TEXT, description TEXT, unit TEXT, type TEXT, data TEXT, attributes TEXT, resource TEXT, scope TEXT);
        PRAGMA ignore_check_constraints = ON;
        INSERT INTO otel_metrics(time, name) VALUES (-1, 'invalid');
      `)
    } finally {
      db.close()
    }
    const before = readFileSync(source)
    cli(source, join(root, 'out.db'), false)
    assert.deepEqual(readdirSync(root), ['telemetry.db'])
    assert.deepEqual(readFileSync(source), before)
  })
})

test('rejects duplicate-ID layouts and inconsistent span ownership before snapshot pruning', async () => {
  await withTempWorkspace(async root => {
    const source = join(root, 'telemetry.db'), out = join(root, 'snapshot.db')
    new OtelStore(source).close()
    const db = new DatabaseSync(source)
    try {
      db.exec(`INSERT INTO otel_session_span_index(trace_id,span_id,row_id,has_start_time,name)
        VALUES('private-trace','old',7,1,'test')`)
      cli(source, out, false)
      db.exec(`DELETE FROM otel_session_span_index;
        ALTER TABLE otel_logs RENAME TO original;
        CREATE TABLE otel_logs AS SELECT * FROM original;
        DROP TABLE original;
        INSERT INTO otel_logs(id,time) VALUES (1, 1), (1, ${Date.now()})`)
      cli(source, out, false)
      assert.equal(existsSync(out), false)
    } finally { db.close() }
  })
})
