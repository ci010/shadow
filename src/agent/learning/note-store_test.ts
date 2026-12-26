import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import { reflectionScope } from '../../sessions/reflection-hook.ts'
import type { SessionState } from '../../sessions/session-store.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { projectStoragePath } from '../../utils/data-paths.ts'
import { ContextReflection } from './context-reflection.ts'

const sessionId = 'web:chat-synthetic', allow = (id: string) => id === sessionId
const none = { markers: [], attempts: [], truncated: false }
function fixture(home: string) {
  const state: SessionState = { projectId: 'a', sessionId, segmentIndex: 0, physicalIdVersion: 2 }
  const point = (i: number) => ({ sessionId, physicalId: physicalSessionId(state), segmentIndex: 0,
    start: i - 1, end: i, model: 'private-model', inputId: `private-${i}`, focus: 'private-focus' })
  const clock = { now: 500 }
  const open = () => new ContextReflection(home, { projectId: 'a', lookup: () => state, enabled: () => true,
    now: () => clock.now, busy: () => false, defaultModel: () => 'private-model', route: () => 'private-route',
    provider() { throw new Error() }, store: { readSessionLog() { throw new Error() } } })
  return { state, clock, point, open }
}

test('legacy attempts stay aggregate-only; migrated markers survive retry, restart and erasure', async () => withTempWorkspace(async home => {
  const { state, point, open } = fixture(home)
  mkdirSync(projectStoragePath(home, '.learning'), { recursive: true })
  const db = new DatabaseSync(projectStoragePath(home, '.learning', 'notes-v1.sqlite'))
  try {
    db.exec(`CREATE TABLE attempts(at INTEGER NOT NULL, trigger TEXT NOT NULL, outcome TEXT NOT NULL,
      prompt INTEGER, completion INTEGER, cached INTEGER);
      INSERT INTO attempts VALUES(100,'idle','empty',10,2,NULL);
      CREATE TABLE pending(physical TEXT PRIMARY KEY, token TEXT NOT NULL, work TEXT NOT NULL,
        failures INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL);
      CREATE TABLE settled(token TEXT PRIMARY KEY, physical TEXT NOT NULL, end INTEGER NOT NULL,
        work TEXT NOT NULL, body TEXT, at INTEGER NOT NULL, recovered INTEGER NOT NULL, note_id TEXT UNIQUE);`)
    for (const i of [1, 2]) {
      const p = point(i)
      const token = createHash('sha256').update(JSON.stringify([sessionId, p.physicalId, p.inputId])).digest('hex')
      const work = JSON.stringify({ point: p, scope: reflectionScope(state), route: 'private-route', inputs: [p.inputId], focuses: [], since: i })
      if (i === 1) db.prepare('INSERT INTO settled VALUES(?,?,1,?,NULL,100,0,NULL)').run(token, p.physicalId, work)
      else db.prepare('INSERT INTO pending VALUES(?,?,?,0,200)').run(p.physicalId, token, work)
    }
  } finally { db.close() }
  let r = open()
  try {
    const { markers, attempts } = r.audit(allow)
    assert.equal(attempts.length, 0); assert.equal(r.profile(100, 101).inputTokens, 10)
    assert.equal(markers.find(m => m.status === 'empty')?.settledAt, 100)
    const marker = markers.find(m => m.status === 'pending')!
    assert.ok(marker.legacy); assert.equal(marker.at, 2)
    await r.reflect({ ...point(2), trigger: 'compact', infer: async () => 'NO_NOTE' })
    await r.stop(); r = open()
    const audit = r.audit(allow)
    assert.equal(audit.attempts[0].markerId, marker.id); assert.equal(audit.attempts[0].reason, 'no_note')
    assert.equal(audit.markers.find(m => m.id === marker.id)?.status, 'empty')
    r.forget(sessionId); assert.deepEqual(r.audit(allow), none); assert.equal(r.profile(0, 1000).attempts, 1)
  } finally { await r.stop() }
}))

test('attempts are metered at completion, never publish provider errors or bypass invalidation', async () => withTempWorkspace(async home => {
  const { point, state, clock, open } = fixture(home)
  const r = open()
  try {
    r.mark(point(1)); clock.now++; r.mark(point(2)); clock.now++
    const pending = r.reflect({ ...point(2), trigger: 'idle', async infer(_, __, meter) {
      meter?.({ promptTokens: 8, completionTokens: 2, totalTokens: 10, cachedTokens: 0 })
      clock.now += 11
      throw new DOMException('private-exception', 'TimeoutError')
    } })
    const current = r.audit(allow).attempts[0]
    assert.equal(current.outcome, 'unresolved'); assert.equal(r.profile(0, 1000).attempts, 0)
    await pending
    assert.equal(r.profile(0, 513).attempts, 0); assert.equal(r.profile(513, 514).inputTokens, 8)
    await r.reflect({ ...point(2), trigger: 'sleep', infer: async () => 'private-note' })
    const audit = r.audit(allow), marker = audit.markers.find(m => m.status === 'note')!
    const attempt = audit.attempts.find(a => a.id === current.id)!
    assert.equal(attempt.markerId, marker.id); assert.equal(attempt.durationMs, 11); assert.equal(attempt.reason, 'timeout')
    assert.equal(attempt.cachedTokens, 0); assert.equal(attempt.outputTokens, 2)
    assert.equal(new Set(audit.attempts.map(a => a.id)).size, 2)
    assert.equal(audit.markers.find(m => m.status === 'merged')?.replacedBy, marker.id)
    assert.equal(marker.model, point(2).model)
    assert.doesNotMatch(JSON.stringify(audit), /private-(?!model)/)
    assert.equal(r.audit(allow, marker.noteId).markers.find(m => m.noteId)?.body, 'private-note')
    assert.deepEqual(r.audit(() => false, marker.noteId), none)
    state.contextResetAt = new Date().toISOString()
    assert.deepEqual(r.audit(allow, marker.noteId), none)
    r.forget(sessionId); delete state.contextResetAt
    assert.deepEqual(r.audit(allow, marker.noteId), none)
  } finally { await r.stop() }
}))

test('forget while running cannot resurrect an attempt or settle an identical new point', async () => withTempWorkspace(async home => {
  const { point, open } = fixture(home)
  const r = open(), active = Promise.withResolvers<void>()
  try {
    r.mark(point(1))
    const done = r.reflect({ ...point(1), trigger: 'idle', infer() { active.resolve(); return new Promise(() => {}) } })
    await active.promise
    const old = r.audit(allow).markers[0].id
    r.forget(sessionId); r.mark(point(1)); await done
    const audit = r.audit(allow)
    assert.notEqual(audit.markers[0].id, old); assert.equal(audit.markers[0].status, 'pending')
    assert.equal(audit.attempts.length, 0); assert.equal(r.profile(0, 1000).attempts, 0)
  } finally { await r.stop() }
  assert.deepEqual(r.audit(allow), none)
}))

test('audit limits rows and coalesced work bytes before lookup, never limiting inventory or profile', async () => withTempWorkspace(async home => {
  const { open, point } = fixture(home)
  const r = open()
  const db = new DatabaseSync(projectStoragePath(home, '.learning', 'notes-v1.sqlite'))
  try {
    r.mark(point(1)); await r.reflect({ ...point(1), trigger: 'idle', infer: async () => 'old detail' })
    const noteId = r.inventory()[0].id
    db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<8192)
      INSERT INTO attempts(id,marker_id,trigger,started,at,outcome)
      SELECT 'attempt-'||n,marker_id,'idle',1,2,'cancelled' FROM seq CROSS JOIN settled;`)
    const capped = r.audit(allow)
    assert.equal(capped.truncated, true); assert.equal(capped.attempts.length, 8192)
    assert.equal(capped.attempts[0].id, 'attempt-8192'); assert.equal(r.profile(0, 1000).attempts, 8193)
    db.exec(`DELETE FROM attempts WHERE outcome='cancelled';
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2049)
      INSERT INTO replaced(marker_id,marked,work,status,successor,at)
      SELECT 'old-'||n,1,work,'merged',marker_id,2 FROM seq CROSS JOIN settled;`)
    let calls = 0
    const limited = r.audit(id => { calls++; return allow(id) })
    assert.equal(calls, 1); assert.equal(limited.truncated, true)
    assert.equal(limited.markers.length, 2049); assert.equal(limited.markers.some(m => m.id === 'old-1'), false)
    db.exec(`DELETE FROM replaced; UPDATE settled SET work=json_set(work,'$.inputs[1]',hex(zeroblob(2100000)))`)
    assert.deepEqual(r.audit(allow, noteId), { ...none, truncated: true })
    assert.equal(r.inventory([noteId])[0].id, noteId)
  } finally { db.close(); await r.stop() }
}))
