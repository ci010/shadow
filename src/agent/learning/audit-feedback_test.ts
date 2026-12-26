import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { SessionState } from '../../sessions/session-store.ts'
import type { SlashCommandContext } from '../../slash-commands/index.ts'
import { AuditFeedback, feedbackUnavailable, type FeedbackRating } from './audit-feedback.ts'

const id = 'c'.repeat(64)
const state: SessionState = { sessionId: 'web:fixture', projectId: 'a', segmentIndex: 0 }
const visible = (changeId: string) => changeId === id
function context(rating: FeedbackRating, sessionId = state.sessionId): SlashCommandContext {
  return { sessionId, admin: true, llm: { model: 'fixture', contextWindow: 4096, temperature: 0 },
    msg: { channel: 'web', chatId: sessionId.slice(4), senderId: 'web-user', admin: true,
      messageId: 'request', platformMessageId: 'request', timestamp: new Date().toISOString(),
      content: `/learn feedback ${id} ${rating}` } }
}

test('one latest rating across sessions, durable but no raw session or text; clear and forget are scoped', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const feedback = new AuditFeedback(db, 'a')
  const other = new AuditFeedback(db, 'b')
  const second = { ...state, sessionId: 'web:second' }
  const foreign = { ...state, projectId: 'b' }
  other.record(context('wrong'), id, 'wrong', () => foreign, visible)
  for (const rating of ['helpful', 'helpful', 'not_useful'] as const) {
    feedback.record(context(rating), id, rating, () => state, visible)
  }
  const rows = new AuditFeedback(db, 'a').audit([state], visible)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0], { changeId: id, rating: 'not_useful', sessionId: state.sessionId, at: rows[0].at })
  assert.ok(rows[0].at > 0)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM audit_feedback').all()), /web:fixture|\/learn/)
  feedback.record(context('applied', second.sessionId), id, 'applied', () => second, visible)
  feedback.forget(state.sessionId)
  assert.deepEqual(feedback.audit([state, second], visible).map(row => row.rating), ['applied'])
  feedback.record(context('clear'), id, 'clear', () => state, visible)
  function *unused(): IterableIterator<SessionState> { assert.fail('empty Project must not enumerate sessions') }
  assert.deepEqual(feedback.audit(unused(), visible), [])
  assert.equal(other.audit([foreign], visible).length, 1)
  other.forget(state.sessionId)
  assert.deepEqual(other.audit([foreign], visible), [])
})

test('reject mismatched message, unadmitted owner and invisible change; recheck scope and permissions at audit', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const feedback = new AuditFeedback(db, 'a')
  const ctx = context('wrong')
  for (const invalid of [undefined, { ...state, projectId: 'b' }, { ...state, sessionId: 'web:other' },
    { ...state, parentSessionId: 'web:parent' }, { ...state, serviceGeneration: 'bot' }]) {
    assert.equal(feedback.record(ctx, id, 'wrong', () => invalid, () => assert.fail()), feedbackUnavailable)
  }
  assert.equal(feedback.record(ctx, id, 'helpful', () => state, visible), feedbackUnavailable)
  assert.equal(feedback.record(ctx, id, 'wrong', () => state, () => false), feedbackUnavailable)
  assert.deepEqual(feedback.audit([state], visible), [])
  feedback.record(ctx, id, 'wrong', () => state, visible)
  assert.deepEqual(feedback.audit([], visible), [])
  assert.deepEqual(feedback.audit([state], () => false), [])
  for (const patch of [{ folderId: 'other' }, { contextResetAt: new Date().toISOString() }, { parentSessionId: 'web:p' }]) {
    assert.deepEqual(feedback.audit([{ ...state, ...patch }], visible), [])
  }
  assert.equal(feedback.audit([{ ...state, segmentIndex: 1 }], visible).length, 1)
})
