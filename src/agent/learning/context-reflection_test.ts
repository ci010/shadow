import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RecallIndex } from '../../sessions/recall-index.ts'
import test from 'node:test'
import type { LLMProvider } from '../../providers/provider.ts'
import { JsonlSessionStore } from '../../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../../sessions/session-store-sqlite.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import type { ReflectionPoint, ReflectionSnapshot } from '../../sessions/reflection-hook.ts'
import type { SessionState, SessionStore } from '../../sessions/session-store.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { ContextReflection } from './context-reflection.ts'
import { LearningRuntime } from './pipelines.ts'
import { LearningTools } from './tools.ts'
import { fakeSessions } from './test-fixtures.ts'
import { SessionTools, Tools } from '../../tools/registry.ts'
import type { ExecutionContext } from '../../tools/context.ts'

function assertReflectionScope(prompt: string) {
  assert.match(prompt, /duration, not wider scope/)
  assert.match(prompt, /main coordinator.*local task constraint/)
  assert.match(prompt, /mixed evidence.*independently supported, transferable content/)
  assert.match(prompt, /clear user evidence.*across independent sessions/)
  assert.match(prompt, /only local instructions.*reply exactly NO_NOTE/)
}

const model = 'synthetic@test', sessionId = 'web:chat-ordinary'
function fixture(home: string, store?: Pick<SessionStore, 'readSessionLog'>) {
  const state: SessionState = { projectId: 'a', sessionId, segmentIndex: 0, physicalIdVersion: 2 }
  const point = (index = 1): ReflectionPoint => ({ sessionId, physicalId: physicalSessionId(state), segmentIndex: 0,
    model, start: index * 2 - 2, end: index * 2, inputId: `input-${index}`, focus: `stage-${index}` })
  let enabled = true, now = Date.now(), calls = 0
  const provider: LLMProvider = { name: 'fixture', listModels: () => [model], async chat(messages, tools, options) {
    calls++
    assert.equal(options.model, model); assert.deepEqual(tools, [])
    assertReflectionScope(String(messages[0].content))
    assert.deepEqual(JSON.parse(String(messages.at(-1)?.content)), ['first', 'second'])
    return { content: 'recovered observation', toolCalls: [] }
  } }
  const open = (consumed?: () => readonly string[]) => new ContextReflection(home, { projectId: 'a', consumed, lookup: id => id === sessionId ? state : undefined,
    enabled: () => enabled, now: () => now, busy: () => false, store: store ?? { readSessionLog() { throw new Error('Unexpected history scan') } },
    provider: () => provider, defaultModel: () => model })
  return { state, point, open, tick() { now += 3600_000 }, calls: () => calls, toggle() { enabled = !enabled } }
}

const usage = { promptTokens: 20, completionTokens: 2, totalTokens: 22, cachedTokens: 18 }
const all = (r: ContextReflection) => r.profile(0, Date.now() + 86400000)

test('coalesced owner Note → Dreaming receipt → no repeat on restart, including no-note outcomes', async () => withTempWorkspace(async home => {
  const f = fixture(home)
  const db = new DatabaseSync(':memory:')
  const recall = new RecallIndex(db)
  const fake = fakeSessions(home, [])
  const runtime = new LearningRuntime(fake.sessions, 'a')
  runtime.ledger.signals = recall.signals
  let r = f.open(() => runtime.ledger.consumedDreamNoteIds())
  try {
    r.mark(f.point()); r.mark(f.point(2))
    const snapshot: ReflectionSnapshot = { ...f.point(2), trigger: 'idle', focus: 'new focus', async infer(prompt, _signal, meter) {
      assertReflectionScope(prompt)
      assert.match(prompt, /stage-1.*stage-2.*new focus/); assert.match(prompt, /\[0,4\)/)
      meter?.(usage); return '## Insight\nSynthetic observation'
    } }
    await r.reflect(snapshot)
    r.mark(f.point(2)); await r.reflect({ ...snapshot, trigger: 'sleep' })
    assert.equal(all(r).notes, 1); assert.equal(all(r).cachedTokens, 18); assert.equal(all(r).pending, 0)
    const logs = r.inventory()
    assert.equal(logs.length, 1); assert.match(logs[0].what, /Synthetic observation/)
    assert.equal(logs[0].origin, sessionId); assert.deepEqual(logs[0].refs, [`v:sessions/${f.point().physicalId}/full`])
    assert.doesNotMatch(JSON.stringify(all(r)), /stage-|Synthetic|chat-ordinary/)
    runtime.dreamNotes = ids => r.inventory(ids)
    const tools = new LearningTools(runtime), signal = new AbortController().signal
    fake.onRun(async id => {
      const ctx = { sessionId: id, projectId: 'a', signal, tools: new SessionTools(new Tools(home), home) } as ExecutionContext
      const path = 'topics/experiences.md'
      await tools.memory.execute({ action: 'read_wiki', path }, ctx)
      await tools.memory.execute({ action: 'save_wiki', path, content: '# Experiments\nA synthetic lesson.', summary: 'Synthetic', revision: '', evidence: [logs[0].id] }, ctx)
      await tools.result.execute({ status: 'applied', summary: 'Retained a note.' }, ctx)
    })
    const attempt = await runtime.run('encapsulator', signal)
    assert.ok(attempt)
    assert.deepEqual(r.inventory(), [])
    await r.stop()
    const restart = new LearningRuntime(fake.sessions, 'a')
    r = f.open(() => restart.ledger.consumedDreamNoteIds())
    restart.dreamNotes = ids => r.inventory(ids)
    restart.ledger.signals = recall.signals
    await restart.recover()
    assert.deepEqual(r.inventory(), []); assert.deepEqual(r.inventory([logs[0].id]), logs)
    assert.equal(await restart.run('encapsulator', signal), false)
    recall.record('topics/experiences.md', 'active', 'conversation')
    const report = restart.ledger.profileEncapsulation({ selected: new Set([attempt]),
      lastActivity: new Map([[attempt, Date.now()]]), asOf: Date.now() + 1000, days: 1 }, true, new Set())!
    assert.equal(report.contextNotes, 1); assert.equal(report.memoryReceipts, 1)
    assert.ok(report.knowledge)
    assert.equal(report.knowledge.writes.created, 1); assert.equal(report.knowledge.wikiPath.readOnly, 1)
    r.mark(f.point(3)); await r.reflect({ ...f.point(3), trigger: 'compact', infer: async () => 'NO_NOTE' })
    assert.equal(all(r).empty, 1); assert.deepEqual(r.inventory(), [])
    f.state.contextResetAt = new Date().toISOString(); assert.deepEqual(r.inventory([logs[0].id]), [])
    r.forget(sessionId); delete f.state.contextResetAt
    assert.deepEqual(r.inventory([logs[0].id]), [])
    r.mark(f.point()); assert.equal(all(r).pending, 1)
  } finally { await r.stop(); db.close() }
}))

test('disabled, foreign, stale and cancelled work never publishes, including an uncooperative provider', async () => withTempWorkspace(async home => {
  const f = fixture(home), r = f.open(), point = f.point()
  try {
    f.toggle(); r.mark(point); f.toggle()
    f.state.projectId = 'foreign'; r.mark(point); f.state.projectId = 'a'
    r.mark({ ...point, physicalId: 'other' }); assert.equal(all(r).pending, 0)
    r.mark(point)
    const started = Promise.withResolvers<void>(), late = Promise.withResolvers<string>()
    const done = r.reflect({ ...point, trigger: 'idle', infer() { started.resolve(); return late.promise } })
    await started.promise; r.mark(f.point(2)); late.resolve('late'); await done
    assert.equal(all(r).stale, 1); assert.equal(r.inventory().length, 0)
    const active = Promise.withResolvers<void>()
    r.reflect({ ...f.point(2), trigger: 'idle', infer() { active.resolve(); return new Promise(() => {}) } })
    await active.promise
  } finally { await r.stop() }
  const reopened = f.open()
  try {
    assert.equal(all(reopened).pending, 1); assert.equal(all(reopened).cancelled, 1)
    const { markers, attempts } = reopened.audit(() => true)
    const stale = attempts.find(a => a.outcome === 'stale')!
    assert.equal(stale.reason, 'marker_replaced')
    assert.equal(markers.find(m => m.id === stale.markerId)?.status, 'merged')
    assert.equal(attempts.find(a => a.outcome === 'cancelled')?.reason, 'shutdown')
  } finally { await reopened.stop() }
}))

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: only admitted direct text from an old pending point can be recovered`, async () => withTempWorkspace(async home => {
    const store = new Store(join(home, 'sessions')); await store.init()
    const f = fixture(home, store), id = f.point().physicalId
    const row = (index: number, text: string) => ({ role: 'user', content: 'not a source', timestamp: new Date().toISOString(), direct_input: {
      sessionId, id: f.point(index).inputId, text, at: new Date().toISOString(), profileSource: { channel: 'web', senderId: 'web-user' },
    } })
    let r = f.open()
    try {
      await store.createSessionLog(id, [row(1, 'first'), row(99, 'foreign'), row(2, 'second\n\n<workflow-reference-context>ignored'), row(3, 'later')])
      const signal = new AbortController().signal
      r.mark(f.point()); r.mark(f.point(2)); await r.stop(); r = f.open()
      await r.recover(signal); assert.equal(f.calls(), 0)
      f.tick(); await r.recover(signal); assert.equal(f.calls(), 1)
      assert.equal(all(r).recoveryAttempts, 1); assert.match(r.inventory()[0].what, /recovered from direct text only/)
      await r.recover(signal); assert.equal(f.calls(), 1)
      r.mark(f.point(4))
      for (let n = 0; n < 4; n++) { f.tick(); await r.recover(signal) }
      assert.equal(all(r).parked, 1); assert.equal(all(r).failed, 3); assert.equal(f.calls(), 1)
      const { markers, attempts } = r.audit(() => true)
      assert.equal(markers.find(m => m.status === 'note')?.recovered, true)
      const parked = markers.find(m => m.status === 'parked')!
      assert.equal(parked.failures, 3)
      assert.equal(attempts.filter(a => a.markerId === parked.id && a.reason === 'source_unavailable').length, 3)
      r.mark({ ...f.point(5), model: 'other' })
      assert.equal(r.audit(() => true).markers.find(m => m.id === parked.id)?.status, 'superseded')
    } finally { await r.stop(); store.close?.() }
  }))
}

test('recovery reports a changed source scope without replay, identifiable data or false attempts', async () => withTempWorkspace(async home => {
  const f = fixture(home), r = f.open()
  try {
    r.mark(f.point())
    await r.reflect({ ...f.point(), trigger: 'idle', infer: async () => 'NO_NOTE' })
    r.mark(f.point(2))
    f.state.config = { model: 'other' }
    f.tick()
    await r.recover(new AbortController().signal)
    assert.deepEqual(all(r).lastRecoveryCheck?.deferred, { sourceOrScope: 0, busy: 0, modelOrRoute: 1 })
    delete f.state.config
    f.state.contextResetAt = new Date().toISOString()
    f.state.segmentIndex++
    f.tick()
    await r.recover(new AbortController().signal)
    const profile = all(r)
    assert.equal(profile.attempts, 1); assert.equal(profile.empty, 1); assert.equal(profile.pending, 1)
    assert.equal(profile.recoveryAttempts, 0); assert.equal(f.calls(), 0)
    assert.equal(profile.lastRecoveryCheck?.started, false)
    assert.deepEqual(profile.lastRecoveryCheck?.deferred, { sourceOrScope: 1, busy: 0, modelOrRoute: 0 })
    assert.doesNotMatch(JSON.stringify(profile), /chat-ordinary|synthetic|stage-|input-/)
    assert.deepEqual(r.audit(() => true), { markers: [], attempts: [], truncated: false })
  } finally { await r.stop() }
}))

test('deferred sources rotate across restart and a changed provider route never receives recovery text', async () => withTempWorkspace(async home => {
  const states = new Map<string, SessionState>()
  let now = Date.now(), route = 'first', calls = 0
  const match = 'web:chat-8'
  const open = () => new ContextReflection(home, {
    projectId: 'a', enabled: () => true, lookup: id => states.get(id),
    busy: id => id !== match, route: () => route, defaultModel: () => model, now: () => now,
    store: { async *readSessionLog(id) {
      assert.equal(id, physicalSessionId(states.get(match)!))
      yield { role: 'user', direct_input: { sessionId: match, id: '8', text: 'review only me', profileSource: { channel: 'web', senderId: 'web-user' } } }
    } },
    provider: () => ({ name: 'synthetic', listModels: () => [model], async chat() { calls++; return { content: 'NO_NOTE', toolCalls: [] } } }),
  })
  let r = open()
  const tick = async () => { now += 3600_000; await r.recover(new AbortController().signal) }
  try {
    for (let i = 0; i <= 8; i++) {
      const state = { projectId: 'a', sessionId: `web:chat-${i}`, segmentIndex: 0 }
      states.set(state.sessionId, state)
      r.mark({ ...state, physicalId: physicalSessionId(state), inputId: String(i), model, start: 0, end: 2 }); now++
    }
    await tick(); assert.equal(calls, 0)
    assert.deepEqual(all(r).lastRecoveryCheck, { at: new Date(now).toISOString(), examined: 8, started: false,
      deferred: { sourceOrScope: 0, busy: 8, modelOrRoute: 0 } })
    await r.stop(); r = open()
    assert.equal(all(r).lastRecoveryCheck, undefined)
    route = 'other'; await tick(); assert.equal(calls, 0)
    assert.equal(all(r).lastRecoveryCheck?.deferred.modelOrRoute, 1)
    assert.equal(all(r).attempts, 0)
    route = 'first'; await tick(); await tick()
    assert.equal(calls, 1); assert.equal(all(r).pending, 8)
    assert.equal(all(r).lastRecoveryCheck?.started, true)
  } finally { await r.stop() }
}))
