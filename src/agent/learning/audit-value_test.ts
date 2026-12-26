import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AuditValue } from './audit-value.ts'

const DAY = 86_400_000, path = 'memory/topics/test-only.md', skill = 'skills/example/SKILL.md'
const hash = (body: string) => createHash('sha256').update(body).digest('hex')
const change = (at: number, body: string, previous = '') => ({
  at, path, revision: hash(body), previousRevision: previous ? hash(previous) : '',
  sessionId: 'writer', sourceSessions: ['original'],
})
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => { if (db.isOpen) db.close() })
  let at = 0
  const now = () => at, audit = new AuditValue(db, now)
  return { db, audit, now, time: (ms: number) => { at = ms } }
}

test('conversation opens match exact path and body, distinct from writer and sources, without plaintext', t => {
  const { audit, time, db, now } = fixture(t)
  const body = 'private example', other = 'memory/concepts/test-only.md'
  time(1)
  audit.record(path, body, 'conversation', 'too-early')
  time(2)
  for (const id of ['writer', 'original', 'reader', 'reader']) audit.record(path, body, 'conversation', id)
  audit.record(path, body, 'excluded', 'background')
  audit.record(path, body, 'unknown', 'unsure')
  audit.record(path, body + '\n', 'conversation', 'wrong-version')
  audit.record(other, body, 'conversation', 'reader')
  for (const p of ['memory/identities/user.md', 'memory/events/log.md', 'skills/../SKILL.md']) {
    audit.record(p, body, 'conversation', 'ignored')
  }
  const rows = db.prepare('SELECT * FROM audit_value_open').all()
  assert.equal(rows.length, 7)
  assert.doesNotMatch(JSON.stringify(rows), /private example|test-only|original|writer/)
  const changes = [change(1, body), { ...change(1, body), path: other }]
  time(30 * DAY)
  const { summary, targets } = new AuditValue(db, now).report(changes, 0, now())
  assert.equal(summary.crossSessionOpens, 3)
  assert.equal(summary.sameSessionOpens, 2)
  assert.equal(summary.distinctCrossSessions, 1)
  assert.equal(summary.changesWithCrossRead, 2)
  assert.equal(summary.withCrossRead7d, 2)
  assert.equal(summary.firstCrossReadMs, 1)
  assert.equal(targets.find(x => x.path === path)?.crossSessionOpens, 2)
  assert.equal(summary.application, 'unknown')
  assert.equal(summary.success, 'unknown')
  assert.equal(summary.userConfirmation, 'unknown')
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), summary)
  const second = fixture(t)
  assert.equal(second.audit.report(changes, 0, now()).summary.crossSessionOpens, 0)
})

test('revert, duplicates, no-op and unsorted writes do not double-credit opens', t => {
  const { audit, time } = fixture(t)
  const a = change(1, 'a'), b = change(3, 'b', 'a'), revert = change(6, 'a', 'b')
  for (const at of [3, 4, 6, 8]) {
    time(at)
    audit.record(path, 'a', 'conversation', 'reader')
  }
  const changes = [revert, a, b, a, change(2, 'a', 'a'), { ...a, revision: '' }]
  time(8 * DAY)
  const { summary } = audit.report(changes, 1, 8 * DAY)
  assert.equal(summary.changes, 3)
  assert.equal(summary.rewrites, 2)
  assert.equal(summary.replacedWithoutObservedCrossRead, 2)
  assert.equal(summary.crossSessionOpens, 1)
  assert.equal(summary.firstCrossReadMs, 2)
  assert.equal(summary.censored7d, 2)
  assert.equal(summary.mature7d, 1)
  assert.equal(summary.withCrossRead7d, 1)
  assert.equal(audit.report(changes, 6, 8).summary.crossSessionOpens, 0)
  assert.equal(audit.report(changes, 6, 9).summary.immature7d, 1)
  assert.equal(audit.report(changes, 7, 9).summary.changes, 0)
})

test('skill body only; week boundary is exclusive, absent body digest is not a negative', t => {
  const { audit, time } = fixture(t)
  const raw = '---\nname: example\n---\nbody', c = { ...change(0, raw), path: skill }
  time(1)
  audit.record(skill, raw, 'conversation', 'reader')
  time(7 * DAY)
  audit.record(skill, 'body', 'conversation', 'reader')
  time(8 * DAY)
  const { summary } = audit.report([{ ...c, bodyRevision: hash('body') }], 0, 8 * DAY)
  assert.equal(summary.crossSessionOpens, 1)
  assert.equal(summary.firstCrossReadMs, 7 * DAY)
  assert.equal(summary.mature7d, 1)
  assert.equal(summary.withCrossRead7d, 0)
  assert.equal(audit.report([c], 0, 8 * DAY).summary.incomplete7d, 1)
})

test('persisted gaps, retention and unavailable db do not manufacture negative evidence', t => {
  const { audit, db, time, now } = fixture(t)
  const changes = [change(1, 'a')]
  time(2)
  audit.record(path, 'a', 'conversation', 'reader')
  time(8 * DAY)
  db.exec('CREATE TRIGGER reject BEFORE INSERT ON audit_value_open BEGIN SELECT RAISE(FAIL, \'test\'); END')
  audit.record(path, 'a', 'conversation', 'reader')
  time(9 * DAY)
  const { summary } = new AuditValue(db, now).report(changes, 0, now())
  assert.equal(summary.coverageGaps, 1)
  assert.equal(summary.mature7d, 1)
  time(66 * DAY)
  const expired = audit.report(changes, 0, now()).summary
  assert.equal(expired.incomplete7d, 1)
  assert.equal(expired.crossSessionOpens, 0)
  assert.equal(db.prepare('SELECT * FROM audit_value_open').all().length, 1)
  audit.record(path, 'a', 'conversation', 'reader')
  assert.equal(db.prepare('SELECT * FROM audit_value_open').all().length, 0)
  db.close()
  audit.record(path, 'a', 'conversation', 'reader')
  assert.equal(new AuditValue(db, now).report(changes, 0, now()).summary.coverageFrom, null)
})

test('bounded input, abort, daily limit and gap across restart', t => {
  const { audit, db, time, now } = fixture(t)
  const c = change(0, 'a')
  assert.throws(() => audit.report([c], 0, 1, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(audit.report(Array(10_001).fill(c), 0, 1).summary.truncated, true)
  time(1)
  for (let i = 0; i < 4100; i++) audit.record(path, 'a', 'conversation', 'reader')
  time(7 * DAY)
  const { summary } = new AuditValue(db, now).report([c], 0, now())
  assert.equal(summary.crossSessionOpens, 4096)
  assert.equal(summary.incomplete7d, 1)
  assert.equal(summary.mature7d, 0)
})

test('read-only reports apply retention and count only in-window changes against the cap', t => {
  const { audit, db, time, now } = fixture(t)
  time(2)
  audit.record(path, 'a', 'conversation', 'expired')
  time(DAY)
  audit.record(path, 'a', 'conversation', 'boundary')
  time(65 * DAY + 1)
  audit.record(path, 'b', 'conversation', 'recent')
  time(66 * DAY)
  db.exec('PRAGMA query_only=ON')
  const wide = audit.report([change(1, 'a')], 0, now()).summary
  assert.equal(wide.crossSessionOpens, 1)
  assert.equal(wide.firstCrossReadMs, DAY - 1)
  assert.equal(wide.coverageGaps, 1)
  const history = Array.from({ length: 10_001 }, (_, i) => ({ ...change(1, 'a'), at: i }))
  const recent = audit.report([...history, change(65 * DAY, 'b', 'a')], 65 * DAY, now()).summary
  assert.equal(recent.truncated, false)
  assert.equal(recent.changes, 1)
  assert.equal(recent.crossSessionOpens, 1)
  assert.equal(recent.coverageGaps, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM audit_value_open').get()?.n, 3)
})

test('Skill packaging changes preserve original body anchor across both window boundaries', t => {
  const { audit, db, time } = fixture(t)
  const first = { ...change(DAY, 'package1'), path: skill, bodyRevision: hash('body') }
  const meta = { ...change(3 * DAY, 'package2', 'package1'), sessionId: 'packager', path: skill, bodyRevision: hash('body') }
  const later = { ...change(8 * DAY, 'package3', 'package2'), path: skill, bodyRevision: hash('new') }
  const changes = [later, meta, first]
  time(4 * DAY)
  audit.record(skill, 'body', 'conversation', 'packager')
  audit.record(skill, 'body', 'conversation', 'writer')
  time(10 * DAY)
  db.exec('PRAGMA query_only=ON')
  const all = audit.report(changes, DAY, 9 * DAY).summary
  assert.equal(all.changes, 2)
  assert.equal(all.rewrites, 1)
  assert.equal(all.coverageGaps, 0)
  assert.equal(all.firstCrossReadMs, 3 * DAY)
  assert.equal(all.withCrossRead7d, 1)
  assert.equal(all.sameSessionOpens, 1)
  assert.deepEqual(audit.report(changes, 2 * DAY, 7 * DAY).targets, [])
  const recent = audit.report(changes, 8 * DAY, 9 * DAY).summary
  assert.equal(recent.changes, 1)
  assert.equal(recent.immature7d, 1)
  assert.equal(recent.followUp7d.denominator, 1)
  assert.equal(recent.followUp7d.numerator, 1)
  assert.equal(audit.report(changes, 10 * DAY, 11 * DAY).summary.followUp7d.changes, 0)
  assert.equal(first.revision, hash('package1'))
})

test('shifted 24h cohort uses later replacement boundaries and excludes gaps and end points', t => {
  const { audit, db, time } = fixture(t)
  const changes = [change(DAY, 'a'), change(2 * DAY, 'b', 'a'), change(5 * DAY, 'c', 'b'),
    { ...change(DAY + 1, 'other'), path: 'memory/topics/other.md' },
    { ...change(DAY + 2, 'missing'), path: skill }]
  time(6 * DAY)
  audit.record(path, 'a', 'conversation', 'too-late')
  time(8 * DAY + 1)
  audit.record('memory/topics/other.md', 'other', 'conversation', 'exactly-seven-days')
  time(9 * DAY)
  db.exec('PRAGMA query_only=ON')
  const { summary } = audit.report(changes, 8 * DAY, 9 * DAY)
  assert.equal(summary.changes, 0)
  const f = summary.followUp7d
  assert.equal(f.from, DAY)
  assert.equal(f.until, 2 * DAY)
  assert.equal(f.changes, 3)
  assert.equal(f.denominator, 1)
  assert.equal(f.numerator, 0)
  assert.equal(f.unevaluable, 2)
  assert.equal(f.replacedEarly, 1)
  assert.equal(f.incomplete, 1)
  assert.equal(f.truncated, false)
  const capped = audit.report([...Array(10_001).fill(changes[0]), change(8 * DAY, 'fresh')], 8 * DAY, 9 * DAY).summary
  assert.equal(capped.followUp7d.truncated, true)
  assert.equal(capped.truncated, false)
  assert.equal(capped.changes, 1)
})
