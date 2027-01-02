import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { HOST_SAMPLE_SCOPE, OtelStore } from './store.ts'
import { sweepTelemetry, TelemetryRetention } from './retention.ts'

const day = 86400_000, now = Date.UTC(2027, 0, 1)
const age = (days: number) => now - days * day
function fixture(db: DatabaseSync) {
  const span = db.prepare('INSERT INTO otel_spans(trace_id,span_id,name,start_time,end_time,status_code) VALUES(?,?,?,?,?,?)')
  const log = db.prepare('INSERT INTO otel_logs(trace_id,time,severity,body) VALUES(?,?,?,?)')
  return {
    span(trace: string, days: number, error = false, complete = true) {
      const time = age(days)
      const row = span.run(trace, 'same-span', 'session.processMessage', time - 5, complete ? time : null, error ? 2 : 0)
      db.prepare(`INSERT OR IGNORE INTO otel_session_span_index(trace_id,span_id,row_id,session_id,has_start_time,name)
        VALUES(?, 'same-span', ?, 'synthetic-private', 1, 'session.processMessage')`).run(trace, row.lastInsertRowid)
    },
    log(trace: string | null, days: number, level = 9) { log.run(trace, age(days), level, 'synthetic-private') },
    count(table: string) { return Number(db.prepare(`SELECT count(*) n FROM otel_${table}`).get()!.n) },
  }
}
function database(run: (db: DatabaseSync, path: string) => void) {
  return withTempWorkspace(async root => {
    const path = join(root, 'otel.db')
    new OtelStore(path).close()
    const db = new DatabaseSync(path)
    try { run(db, path) } finally { db.close() }
  })
}

test('estimate is read-only; offline expiry uses the last event and the highest severity of the entire trace', () => database((db, path) => {
  const f = fixture(db)
  f.span('ordinary', 15); f.span('ordinary', 16); f.log('ordinary', 20)
  f.span('late-log', 100); f.log('late-log', 1)
  f.span('late-span', 1); f.log('late-span', 100)
  f.span('error', 30, true); f.log('error', 31)
  f.span('error-log', 30); f.log('error-log', 31, 17)
  f.span('expired-error', 91, true); f.log('expired-error', 91, 17)
  f.span('incomplete', 100, false, false); f.log('incomplete', 120)
  f.span('', 100); f.span('unknown-time', 100)
  db.exec("INSERT INTO otel_logs(trace_id,time) VALUES('unknown-time',0)")
  f.log(null, 8, 5); f.log('', 15); f.log(null, 91, 17)
  f.log(null, 7, 5); f.log(null, 14); f.log('', 90, 17)
  const expected = { traces: 2, spans: 3, logs: 5 }
  const ro = new DatabaseSync(path, { readOnly: true })
  try { assert.deepEqual(sweepTelemetry(ro, now, { dryRun: true }), expected) } finally { ro.close() }
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='otel_hourly'").get(), undefined)
  const before = f.count('spans'), logs = f.count('logs'), index = f.count('session_span_index')
  assert.deepEqual(sweepTelemetry(db, now, { dryRun: false }), expected)
  assert.equal(f.count('spans'), before - 3)
  assert.equal(f.count('logs'), logs - 5)
  assert.equal(f.count('session_span_index'), index - 2)
  assert.equal(db.prepare('SELECT count(*) n FROM otel_session_span_index i LEFT JOIN otel_spans s ON i.row_id=s.id WHERE s.id IS NULL').get()?.n, 0)
  assert.deepEqual(sweepTelemetry(db, now, { dryRun: false }), { traces: 0, spans: 0, logs: 0 })
  const totals = db.prepare('SELECT sum(samples) n,sum(errors) err,sum(total_value) ms FROM otel_hourly').get()!
  assert.deepEqual([totals.n,totals.err,totals.ms], [8,3,15])
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM otel_hourly').all()), /private|ordinary|expired-error/)
}))

test('online protection persists across restart, never splits mixed-age, live, legacy or oversized traces', () => database(db => {
  const f = fixture(db)
  f.span('legacy', 120); f.log(null, 150)
  new TelemetryRetention(db, age(110))
  f.log('legacy', 100); f.span('active', 100); f.log('active', 100)
  f.span('recent', 100); f.log('recent', 1)
  f.span('expired', 30); f.log('expired', 30)
  f.log(null, 10, 5); f.log(null, 80, 17)
  f.span('large', 100)
  for (let i = 0; i < 513; i++) f.log('large', 100)
  const policy = new TelemetryRetention(db, now)
  let steps = 0
  while (policy.step(now, new Set(['active']))) assert.ok(++steps < 30)
  assert.equal(f.count('spans'), 4)
  assert.equal(f.count('session_span_index'), 4)
  assert.equal(f.count('logs'), 518)
  assert.equal(db.prepare('SELECT sum(samples) n FROM otel_hourly').get()?.n, 3)
  assert.equal(db.prepare('SELECT count(*) n FROM otel_logs WHERE trace_id IS NULL').get()?.n, 2)
  policy.step(now + day, new Set())
  assert.equal(db.prepare("SELECT count(*) n FROM otel_spans WHERE trace_id='active'").get()?.n, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM otel_logs WHERE trace_id='large'").get()?.n, 513)
}))

test('failed deletion rolls back raw rows, ownership and hourly totals together', () => database(db => {
  const f = fixture(db)
  const policy = new TelemetryRetention(db, age(100))
  f.span('expired', 22); f.log('expired', 23)
  db.exec("CREATE TRIGGER stop BEFORE DELETE ON otel_spans BEGIN SELECT RAISE(ABORT,'synthetic'); END")
  assert.throws(() => policy.step(now, new Set()), /synthetic/)
  assert.equal(f.count('hourly'), 0)
  assert.equal(f.count('spans'), 1); assert.equal(f.count('logs'), 1); assert.equal(f.count('session_span_index'), 1)
  db.exec('DROP TRIGGER stop')
  policy.step(now, new Set())
  assert.equal(f.count('logs'), 0); assert.equal(f.count('spans'), 0); assert.equal(f.count('session_span_index'), 0)
  f.log(null, 0)
  assert.equal(db.prepare('SELECT id FROM otel_logs').get()?.id, 2)
}))

test('host metric expiry rolls up known values once, does not store raw labels, expires old aggregates', () => database((db, path) => {
  const store = new OtelStore(path)
  try {
    const gauge = (name: string) => ({ name, gauge: { dataPoints: [2,6].map(asDouble => ({ timeUnixNano: String(BigInt(age(15))*1000000n), asDouble })) } })
    store.ingestMetrics({ resourceMetrics: [{ scopeMetrics: [{ scope: HOST_SAMPLE_SCOPE, metrics: [gauge('shadow.host.rss'), gauge('shadow.host.private')] }] }] })
    for (let i = 0; i < 2; i++) store.pruneHostSamples(age(14))
    const rollups = db.prepare('SELECT kind,samples,total_value,max_value FROM otel_hourly').all()
    assert.deepEqual(rollups.map(Object.values), [['shadow.host.rss', 2, 8, 6]])
    new TelemetryRetention(db, now).step(now + day * 366, new Set())
    assert.equal(fixture(db).count('hourly'), 0)
  } finally { store.close() }
}))

test('batch limits hold across streams, and text-only OTLP errors protect the entire trace', () => database(db => {
  const f = fixture(db)
  const policy = new TelemetryRetention(db, age(100))
  for (let i = 0; i < 20; i++) f.log(null, 20)
  for (let i = 0; i < 510; i++) f.span('parallel', 30)
  f.log('parallel', 30)
  f.log('hold', 30, 0); f.span('hold', 32)
  db.exec("UPDATE otel_logs SET severity_text='ERROR2' WHERE trace_id='hold'")
  f.log(null, 32, 0)
  db.exec("UPDATE otel_logs SET severity_text='fatal4' WHERE severity=0 AND trace_id IS NULL")
  assert.deepEqual(sweepTelemetry(db, now, { dryRun: true }), { traces: 1, logs: 21, spans: 510 })
  assert.ok(policy.step(now, new Set()))
  assert.equal(f.count('spans'), 511)
  let n = 0
  while (policy.step(now, new Set())) assert.ok(++n < 40)
  assert.equal(f.count('spans'), 1)
  assert.equal(f.count('logs'), 2)
  assert.deepEqual(sweepTelemetry(db, now, { dryRun: true }), { traces: 0, logs: 0, spans: 0 })
}))

test('owner timer never removes a live trace or continues after store close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now })
  await database((db, path) => {
    const f = fixture(db)
    new TelemetryRetention(db, age(100))
    const store = new OtelStore(path, { retention: true })
    f.span('live', 20); f.span('cold', 20)
    store.registerLiveSpan('live', 'child', () => { throw new Error('must not inspect live payloads') })
    t.mock.timers.tick(90_000)
    assert.equal(f.count('spans'), 1)
    assert.equal(db.prepare('SELECT trace_id FROM otel_spans').get()?.trace_id, 'live')
    store.close()
    t.mock.timers.tick(day)
    assert.equal(f.count('spans'), 1)
  })
})
