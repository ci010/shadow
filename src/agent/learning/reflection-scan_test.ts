import assert from 'node:assert/strict'
import test from 'node:test'
import type { ChatMessage } from '../../providers/provider.ts'
import { formatSessionHistory, historyCoordinates, sessionHistoryLineAt } from '../../sessions/history-view.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { LearningRuntime } from './pipelines.ts'
import { fakeSessions } from './test-fixtures.ts'
import { encapsulationEvidence } from './inputs.ts'

const signal = () => new AbortController().signal

test('streaming coordinates match VFS for every prefix including hidden messages and paired tool activity', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'hidden\ntext' },
    { role: 'user', content: '中文😀\nsecond line' },
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'a/b', function: { name: 'read', arguments: '{"path":"page"}' } }] },
    { role: 'tool', tool_call_id: 'a/b', content: 'first\nsecond\n' },
    { role: 'user', name: '__work_realignment__', content: 'hidden' },
    { role: 'assistant', content: 'done' },
  ]
  const coordinates = [...historyCoordinates(messages, 'physical')]
  assert.equal(coordinates.length, messages.length + 1)
  for (const [i, point] of coordinates.entries()) {
    const text = formatSessionHistory(messages.slice(0, i), true, 'physical')
    assert.deepEqual(point, { line: sessionHistoryLineAt(messages, i, true), fullLine: sessionHistoryLineAt(messages, i, false),
      bytes: Buffer.byteLength(text), characters: text.length })
  }
})

test('one physical read through dispatch; prefer human turn then phase, and rotate even across restart', async () => withTempWorkspace(async workspace => {
  const f = fakeSessions(workspace, ['large', 'small'].map(sessionId => ({ sessionId, segmentIndex: 0, total: 1 })))
  const messages: ChatMessage[] = Array.from({ length: 900 }, () => ({ role: 'user', content: 'text' }))
  messages[235] = { role: 'user', content: [{ type: 'text', text: '<sender id="human" name="Human" chat="direct" />' }] }
  messages[246] = { role: 'assistant', content: 'phase complete' }
  let reads = 0
  const original = f.sessions.getHistory.bind(f.sessions)
  f.sessions.getHistory = async (...args) => {
    if (args[0] !== 'large') return original(...args)
    reads++
    return { messages, total: messages.length }
  }
  const runtime = new LearningRuntime(f.sessions, 'a')
  f.onRun(async id => runtime.ledger.propose(runtime.ledger.batchFor(id)!.id, 'no_change', 'Reviewed'))
  await runtime.run('reflector', signal())
  assert.equal(reads, 1)
  assert.equal(runtime.lastSourceScan?.segments, 1)
  assert.equal(runtime.lastSourceScan?.messages, 900)
  assert.equal(runtime.lastSourceScan?.selectedMessages, 235)
  const next = await new LearningRuntime(f.sessions, 'a').sources(signal())
  assert.equal(next[0].sessionId, 'small')
  assert.equal(next[1].offset, 235)
  messages[235 + 250] = { role: 'assistant', content: 'second phase complete' }
  assert.equal((await runtime.sources(signal()))[1].end, 235 + 251)
}))

test('exhausted hint skips only unchanged version and expires without hit renewal', async t => withTempWorkspace(async workspace => {
  const state = { sessionId: 'empty', segmentIndex: 0, total: 0 }
  const f = fakeSessions(workspace, [state])
  const runtime = new LearningRuntime(f.sessions, 'a')
  let clock = 1
  t.mock.method(performance, 'now', () => clock)
  await runtime.sources(signal())
  assert.equal(runtime.lastSourceScan?.segments, 1)
  clock += 5 * 3600000
  await runtime.sources(signal())
  assert.equal(runtime.lastSourceScan?.segments, 0)
  clock += 3600000
  await runtime.sources(signal())
  assert.equal(runtime.lastSourceScan?.segments, 1)
  state.total = 1
  f.records.get('empty')!.lastActivityAt = new Date(0).toISOString()
  assert.equal((await runtime.sources(signal()))[0].end, 1)
  assert.equal(runtime.lastSourceScan?.overviewBytes, Buffer.byteLength('    #1 [USER]\nhello'))
}))

test('only exact successful upstream briefings qualify; no new refs and legacy inputs remain intact', async () => withTempWorkspace(async workspace => {
  const f = fakeSessions(workspace, [{ sessionId: 'source', segmentIndex: 0, total: 1 }])
  const runtime = new LearningRuntime(f.sessions, 'a')
  const log = { id: 'test', origin: 'source', who: 'fixture', when: 'then', path: 'events', summary: 'brief', what: 'brief', refs: ['ref'] }
  const { ledger } = runtime
  const batch = ledger.create('reflector', await runtime.sources(signal()), [])
  ledger.bind(batch.id, 'attempt')
  ledger.log(batch.id, log)
  ledger.propose(batch.id, 'applied', 'Recorded')
  assert(!ledger.confirmedReflection(log))
  ledger.complete(batch.id)
  const restored = new LearningRuntime(f.sessions, 'a').ledger
  assert(restored.confirmedReflection(log))
  const changed = { ...log, what: 'different' }, legacy = { ...log, summary: undefined }
  const packet = encapsulationEvidence([log, changed, legacy], entry => restored.confirmedReflection(entry))
  assert('reflectionEvidence' in packet[0])
  assert.deepEqual(packet[0].refs, log.refs)
  assert.deepEqual(packet.slice(1), [changed, legacy])
  assert.deepEqual(restored.logsFor('encapsulator'), [log])
  const consumer = new LearningRuntime(f.sessions, 'a')
  f.onRun(async id => {
    const assigned = consumer.ledger.batchFor(id)!
    assert.deepEqual(assigned.inputEvents, [log])
    consumer.ledger.propose(assigned.id, 'no_change', 'Reviewed reported observation')
  })
  await consumer.run('encapsulator', signal())
  assert.match(f.started[0].task!, /"reflectionEvidence":/)
  assert.match(f.started[0].task!, /references grant no additional access/)
  assert.deepEqual(consumer.ledger.logsFor('encapsulator'), [])
}))

test('truncated pending snapshot cannot acknowledge missing messages or dispatch an expanded range', async () => withTempWorkspace(async workspace => {
  const state = { sessionId: 'source', segmentIndex: 0, total: 4 }
  const f = fakeSessions(workspace, [state])
  const runtime = new LearningRuntime(f.sessions, 'a')
  const source = (await runtime.sources(signal()))[0]
  const batch = runtime.ledger.create('reflector', [source], [])
  state.total = 2
  await assert.rejects(runtime.run('reflector', signal()), /no longer exists/)
  assert.equal(f.started.length, 0)
  assert.equal(runtime.ledger.cursor(source), 0)
  assert.deepEqual(runtime.ledger.batch(batch.id).sources, [source])
}))

for (const verified of [true, false]) test(`excluded mixed reservation reopens only its gap before a ${verified ? 'verified' : 'pending'} suffix`, async () => withTempWorkspace(async workspace => {
  const f = fakeSessions(workspace, [{ sessionId: 'A', segmentIndex: 0, total: 230 }, { sessionId: 'B', segmentIndex: 0, total: 1 }])
  const initial = new LearningRuntime(f.sessions, 'a')
  const [a, b] = await initial.sources(signal())
  const prefix = { ...a, end: 100 }
  const first = initial.ledger.create('reflector', [prefix, b], [])
  initial.ledger.bind(first.id, 'failed')
  initial.ledger.interrupt(first.id, 'incomplete')
  const suffix = initial.ledger.create('reflector', [{ ...a, offset: 100, end: 200 }], [])
  if (verified) {
    initial.ledger.bind(suffix.id, 'later')
    initial.ledger.propose(suffix.id, 'no_change', 'Reviewed suffix')
    initial.ledger.complete(suffix.id)
  } else initial.ledger.defer(suffix.id, false)
  assert.equal(initial.ledger.cursor(a), 0)
  assert.equal(initial.ledger.selectionCursor(a), 200)
  f.records.get('B')!.parentSessionId = 'parent'
  const runtime = new LearningRuntime(f.sessions, 'a')
  await runtime.recover()
  assert(runtime.ledger.batch(first.id).excluded)
  assert.deepEqual(runtime.ledger.selectionWindow(a), { offset: 0, limit: 100 })
  assert.throws(() => runtime.ledger.create('reflector', [{ ...a, end: 101 }], []), /reservation conflict/)
  assert.deepEqual(await runtime.sources(signal(), true), [prefix])
  f.onRun(async id => {
    const batch = runtime.ledger.batchFor(id)!
    assert.deepEqual(batch.sources, [prefix])
    runtime.ledger.propose(batch.id, 'no_change', 'Repaired gap only')
  })
  await runtime.run('reflector', signal())
  assert.equal(runtime.lastSourceScan?.selectedMessages, 100)
  const restarted = new LearningRuntime(f.sessions, 'a')
  assert.equal(restarted.ledger.cursor(a), verified ? 200 : 100)
  assert.equal(restarted.ledger.cursor(b), 0)
  assert.deepEqual(await restarted.sources(signal(), true), [{ ...a, offset: 200 }])
  if (!verified) {
    restarted.ledger.bind(suffix.id, 'retried')
    restarted.ledger.propose(suffix.id, 'no_change', 'Reviewed suffix')
    restarted.ledger.complete(suffix.id)
    assert.equal(restarted.ledger.cursor(a), 200)
  }
}))

test('48 half-hour checks: reuse selected tails and recheck at 6h when a live stamp is unavailable', async t => withTempWorkspace(async workspace => {
  const state = { sessionId: 'source', segmentIndex: 3, total: 50 }
  const f = fakeSessions(workspace, [state])
  // Simulate a store with no reliable stamp for the current segment.
  f.sessions.learningLogStamp = async (_, segment) => segment < state.segmentIndex ? 'closed' : undefined
  const runtime = new LearningRuntime(f.sessions, 'a')
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const reads = t.mock.method(f.sessions, 'getHistory')
  let messages = 0, hits = 0, rechecks = 0, selected = 0
  for (let tick = 0; tick < 48; tick++) {
    clock = tick * 1800000
    const sources = await runtime.sources(signal(), true)
    const stats = runtime.lastSourceScan!
    messages += stats.messages
    hits += stats.cacheHits ?? 0
    rechecks += stats.rechecks ?? 0
    assert.equal(stats.rechecks, tick > 0 && tick % 12 === 0 ? 4 : 0)
    selected += stats.selectedMessages
    if (!tick) {
      const batch = runtime.ledger.create('reflector', sources, [])
      runtime.ledger.bind(batch.id, 'attempt')
      runtime.ledger.propose(batch.id, 'no_change', 'Reviewed')
      runtime.ledger.complete(batch.id)
    } else assert.deepEqual(sources, [])
  }
  // Old policy read all four segments at ticks 0 (selection), 1 (exhaustion), 13, 25, 37.
  assert.deepEqual({ reads: reads.mock.callCount(), messages, hits, rechecks, selected },
    { reads: 7, messages: 350, hits: 185, rechecks: 12, selected: 200 })
  state.total++ // Silent growth without advancing the fingerprint.
  clock = 24 * 3600000
  const tails = await runtime.sources(signal(), true)
  assert.equal(runtime.lastSourceScan!.rechecks, 4)
  assert.deepEqual(tails.map(s => [s.offset, s.end]), Array(4).fill([50, 51]))
  assert.deepEqual(await runtime.sources(signal(), true), tails, 'observed but unreserved tails remain selectable')
}))

test('manual checks bypass hints and automatic retries reload pinned coordinates on a cache hit', async () => withTempWorkspace(async workspace => {
  const state = { sessionId: 'source', segmentIndex: 0, total: 2 }
  const f = fakeSessions(workspace, [state])
  const runtime = new LearningRuntime(f.sessions, 'a')
  const original = await runtime.sources(signal())
  const pending = runtime.ledger.create('reflector', original, [])
  f.onRun(async id => {
    const batch = runtime.ledger.batchFor(id)!
    assert.deepEqual(batch.sources, batch.id === pending.id ? original : [{ ...original[0], offset: 2, end: 3 }])
    runtime.ledger.propose(batch.id, 'no_change', 'Reviewed')
  })
  await runtime.run('reflector', signal())
  assert.equal(runtime.lastSourceScan!.cacheHits, 1)
  assert.equal(runtime.lastSourceScan!.messages, 2)
  assert.equal(runtime.ledger.cursor(original[0]), 2)
  state.total++
  await runtime.run('reflector', signal(), undefined, undefined, undefined, true)
  assert.equal(runtime.lastSourceScan!.cacheHits, 0)
  assert.equal(runtime.lastSourceScan!.rechecks, 0)
  assert.equal(runtime.ledger.cursor(original[0]), 3)
}))
