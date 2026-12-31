import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ActiveAudit } from '../agent/learning/active-audit.ts'
import { auditDiff } from '../agent/learning/audit-diff.ts'
import { AuditFeedback } from '../agent/learning/audit-feedback.ts'
import { AuditValue } from '../agent/learning/audit-value.ts'
import { learningSnapshot, type AuditSources } from '../agent/learning/audit.ts'
import { ContextReflection } from '../agent/learning/context-reflection.ts'
import { LearningRuntime } from '../agent/learning/pipelines.ts'
import { LearningTools } from '../agent/learning/tools.ts'
import { fakeSessions } from '../agent/learning/test-fixtures.ts'
import { MaintenanceGate } from '../agent/learning/maintenance-gate.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { createLearningHandler } from './learning.ts'
import { createMemoryHandler } from './mounts.ts'
import { VirtualFs } from './virtual-fs.ts'

const signal = new AbortController().signal
const state = (sessionId: string): SessionState => ({ sessionId, projectId: 'a', segmentIndex: 0, physicalIdVersion: 2 })

test('private audit joins active edits, Notes, Dreaming receipts and explicit feedback without recalling or replaying', () => withTempWorkspace(async home => {
  const owner = state('web:owner'), other = state('web:other')
  const db = new DatabaseSync(':memory:')
  let now = Date.now() - 100
  const value = new AuditValue(db, () => now), feedback = new AuditFeedback(db, 'a'), active = new ActiveAudit(home, 'a')
  const fake = fakeSessions(home, []), runtime = new LearningRuntime(fake.sessions, 'a')
  const lookup = (id: string) => [owner, other].find(s => s.sessionId === id)
  const reflection = new ContextReflection(home, { projectId: 'a', enabled: () => true, busy: () => false, lookup,
    store: { readSessionLog() { throw new Error('Unexpected history scan') } }, provider: () => assert.fail(), defaultModel: () => 'model' })
  const ctx: ExecutionContext = { sessionId: owner.sessionId, physicalSessionId: physicalSessionId(owner), projectId: 'a', signal,
    tools: new SessionTools(new Tools(home), home), admin: true, channel: 'web', inputSource: 'user', senderId: 'web-user', chatId: 'owner', messageId: 'input' }
  ctx.tools.setExecutionScope('session', [])
  const sources: AuditSources = { projectId: 'a', owners: () => [owner.sessionId, other.sessionId], lookup, reflection, active, value, feedback,
    ledger: runtime.ledger, gate: new MaintenanceGate(home) }
  const vfs = new VirtualFs(), audit = createLearningHandler(sources, () => now)
  vfs.mount('v:learning', 'private', audit.read, audit.list)
  const read = async (path: string) => JSON.parse((await vfs.resolve(`v:learning/${path}`, ctx))!)
  try {
    const point = { sessionId: owner.sessionId, physicalId: ctx.physicalSessionId, start: 0, end: 3, inputId: 'first', segmentIndex: 0, model: 'model' }
    reflection.mark(point)
    await reflection.reflect({ ...point, trigger: 'idle', async infer() { return 'Private finding' } })
    const note = reflection.inventory()[0].id
    runtime.dreamNotes = ids => reflection.inventory(ids)
    const tools = new LearningTools(runtime), path = 'topics/experiment.md'
    fake.onRun(async sessionId => {
      const context = { ...ctx, sessionId }
      await tools.memory.execute({ action: 'read_wiki', path }, context)
      await tools.memory.execute({ action: 'save_wiki', path, content: 'Review content', summary: 'Summary', revision: '', evidence: [note] }, context)
      await tools.result.execute({ status: 'applied', summary: 'Receipt detail' }, context)
    })
    await runtime.run('encapsulator', signal)
    const saved = await readFile(join(home, 'memory', path), 'utf8')
    const wiki = createMemoryHandler(home, 'a', undefined, (change, context) => active.record(change, context, other))
    await wiki.write('topics/active.md', { content: 'Active edit' }, { ...ctx, sessionId: other.sessionId, physicalSessionId: physicalSessionId(other) })
    now = Date.now() + 10
    const evidence = await read(`notes/${note}`)
    assert.equal(evidence.marker.body, 'Private finding')
    assert.equal(evidence.dreams[0].review.status, 'cited')
    assert.equal(evidence.dreams[0].acknowledged, true)
    const dream = await read(evidence.dreams[0].path.slice('v:learning/'.length))
    assert.equal(dream.receipts[0].outcome.summary, 'Receipt detail')
    const change = await read(`changes/${dream.changes[0]}`)
    assert.match(change.diff, /Review content/)
    assert.equal(change.notes[0], `v:learning/notes/${note}`)
    assert.equal((await read(change.history.slice('v:learning/'.length))).total, 2)
    assert.equal((await read('changes')).total, 2)
    assert.equal((await read('sessions/web%3Aowner')).total, 5)
    assert.equal((await read('stats')).value.crossSessionOpens, 0)
    assert.equal((await read('unresolved')).total, 0)
    assert.doesNotMatch(JSON.stringify(await vfs.list('v:learning', ctx)), /Private finding|Review content|Active edit|Receipt detail/)
    assert.throws(() => vfs.write('v:learning/feedback', { content: 'yes' }, ctx), /read-only/)
    assert.equal(fake.started.length, 1)
    assert.deepEqual(runtime.ledger.consumedDreamNoteIds(), [note])
    value.record(`memory/${path}`, saved, 'conversation', other.sessionId)
    now++
    assert.equal((await read('stats')).value.crossSessionOpens, 1)
    assert.equal((await read('value/7d')).rows.find((r: {path: string}) => r.path === change.path).crossSessionOpens, 1)
    const msg = { channel: 'web', senderId: 'web-user', messageId: 'rating', platformMessageId: 'rating', admin: true,
      chatId: 'owner', content: `/learn feedback ${change.id} wrong`, timestamp: new Date().toISOString() }
    feedback.record({ msg, sessionId: owner.sessionId, admin: true, llm: { model: 'fixture', temperature: 0, contextWindow: 4096 } },
      change.id, 'wrong', lookup, id => learningSnapshot(sources).ids.has(id))
    now = Date.now() + 100
    assert.equal((await read('stats/7d')).explicitFeedback.ratings.wrong, 1)
    const scheduled = { ...ctx, inputSource: 'event' as const, isCronWorkTurn: () => true }
    assert.throws(() => audit.summary({ ...scheduled, isCronWorkTurn: undefined }, '7d'), /administrator/)
    assert.throws(() => audit.read('notes', { ...ctx, javascriptInvocation: true }), /administrator/)
    assert.doesNotMatch(JSON.stringify(audit.summary(scheduled, '7d')), /Private finding|topics|web:owner|Receipt detail/)
    assert.throws(() => audit.read('notes', scheduled), /administrator/)
    for (const denied of [{ channel: 'discord' }, { projectId: 'b' }, { isGroup: true }, { admin: false }, { sessionId: 'web:missing' }]) {
      assert.throws(() => vfs.list('v:learning', { ...ctx, ...denied }), /administrator/)
      assert.throws(() => vfs.resolve('v:learning/overview', { ...ctx, ...denied }), /administrator/)
    }
    const originalGate = sources.gate
    sources.gate = { hiddenInView: () => p => p === change.path, visibilityRevision: () => '', assertView() {} }
    assert.equal((await read('dreams')).total, 0)
    assert.equal((await read('feedback')).total, 0)
    sources.gate = originalGate
    const pending = { ...point, start: 3, end: 5, inputId: 'pending' }
    reflection.mark(pending)
    const comparison = audit.summary(scheduled, '7d').coverage.reflectionComparison
    assert.deepEqual(comparison.endedAttempts, { total: 1, visible: 1, outsideView: 0 })
    assert.deepEqual(comparison.backlogIncludingParked, { total: 1, visible: 1, outsideView: 0 })
    owner.folderId = 'changed'
    const filtered = audit.summary(scheduled, '7d')
    assert.equal(filtered.coverage.reflectionTruncated, false)
    assert.equal(filtered.reflection.attempts, 0)
    assert.equal(filtered.backlogNow.pending, 0)
    assert.deepEqual(filtered.coverage.reflectionComparison.endedAttempts, { total: 1, visible: 0, outsideView: 1 })
    assert.deepEqual(filtered.coverage.reflectionComparison.backlogIncludingParked, { total: 1, visible: 0, outsideView: 1 })
    assert.doesNotMatch(JSON.stringify(filtered), /Private finding|topics|web:owner|Receipt detail/)
    await assert.rejects(read(`notes/${note}`), /unavailable/)
    assert.equal((await read('dreams')).total, 0)
    delete owner.folderId
    const fail = () => reflection.reflect({ ...pending, trigger: 'idle', infer: async () => '' })
    const running = fail()
    now = Date.now() + 100
    const inFlight = audit.summary(scheduled, '7d')
    assert.equal(inFlight.reflection.outcomes.unresolved, 1)
    assert.deepEqual(inFlight.coverage.reflectionComparison.endedAttempts, comparison.endedAttempts)
    await running; await fail(); await fail()
    const parked = audit.summary(scheduled, '7d')
    assert.equal(parked.backlogNow.pending, 0)
    assert.equal(parked.backlogNow.parked, 1)
    assert.deepEqual(parked.coverage.reflectionComparison.backlogIncludingParked, comparison.backlogIncludingParked)
    reflection.forget(owner.sessionId)
    assert.equal((await read('notes')).total, 0)
    assert.equal((await read('dreams')).total, 0)
    await assert.rejects(read(`changes/${change.id}`), /unavailable/)
    assert.equal((await read('changes')).total, 1)
  } finally { await reflection.stop(); active.close(); db.close() }
}))

test('audit excerpts are bounded and omit common sensitive content', () => {
  assert.equal(auditDiff('same', 'same'), '')
  assert.match(auditDiff('a\n', 'b\n'), /-a\n\+b/)
  assert.doesNotMatch(auditDiff('', 'password: example'), /example/)
  const diff = auditDiff('', 'x'.repeat(10_000))
  assert(diff.length <= 4096); assert.match(diff, /truncated/)
})
