import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fingerprint } from './ledger.ts'
import type { ChatMessage } from '../../providers/provider.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import { formatSessionHistory } from '../../sessions/history-view.ts'
import { ReadTool } from '../../tools/read.ts'
import { VirtualFs } from '../../vfs/virtual-fs.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { LearningRuntime, learningTask } from './pipelines.ts'
import { fakeSessions } from './test-fixtures.ts'
import { LearningTools } from './tools.ts'

const context = (sessionId: string) => ({ sessionId, projectId: 'a', tools: {}, signal: new AbortController().signal }) as ExecutionContext
const signal = () => new AbortController().signal
function fixture(workspace: string) {
  const sessionId = 'web:source'
  const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,c2VjcmV0' } }
  const messages: ChatMessage[] = [
    { role: 'user', content: '[image attachment: inline data omitted]' },
    { role: 'user', content: [image] },
    { role: 'tool', tool_call_id: 'read', content: [image] },
    { role: 'tool', tool_call_id: 'other', content: [{ type: 'text', text: '[object Object]' }] },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/' } }] },
  ]
  const f = fakeSessions(workspace, [{ sessionId, segmentIndex: 0, total: messages.length }])
  const physicalId = physicalSessionId(f.records.get(sessionId)!)
  const source = { sessionId, physicalId, segmentIndex: 0, offset: 0, end: messages.length }
  f.sessions.getHistory = async (id, query) => {
    if (id !== sessionId) return { messages: [], total: 0 }
    assert.equal(query?.physicalId, physicalId)
    const start = query?.offset ?? 0
    return { messages: messages.slice(start, start + (query?.pageSize ?? messages.length)), total: messages.length }
  }
  const first = { physicalId, message: 2, kind: 'inline_image_omitted' }
  const second = { physicalId, message: 3, kind: 'tool_image_object' }
  const result = (items = [first]) => ({ status: 'partial', summary: 'essential evidence unavailable', mediaGaps: { onlyUnresolved: true, items } })
  const runtime = new LearningRuntime(f.sessions, 'a')
  function start(id: string, attempt: string) {
    runtime.ledger.bind(id, attempt)
    f.records.set(attempt, { sessionId: attempt, segmentIndex: 0, projectId: 'a' })
    return (args: Record<string, unknown>) => new LearningTools(runtime).result.execute(args, context(attempt))
  }
  return { ...f, source, messages, first, second, runtime, result, start }
}

test('normal retry focuses exact physical lines; restart keeps media parked without acknowledging or blocking later work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 1, 1) })
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    let runtime = f.runtime
    f.onRun(async id => {
      const first = f.started.length === 1
      if (!first) {
        const path = `v:sessions/${f.source.physicalId}/full`
        const vfs = new VirtualFs()
        const content = 'header\n\n' + formatSessionHistory(f.messages)
        vfs.mount('v:sessions', 'fixture', () => content, () => [{ name: `${f.source.physicalId}/full`, content }])
        const reader = new ReadTool(workspace, vfs, (session, p, start, lines) => runtime.reportOverviewPage(session, p, start, lines.length))
        await reader.execute({ path, offset: 9, limit: 2 }, context(id))
        await reader.execute({ path, offset: 7, limit: 1 }, context(id))
        assert.equal(runtime.mediaCoverage(id)?.mediaRechecked, false)
        await reader.execute({ path, offset: 6, limit: 1 }, context(id))
        assert.equal(runtime.mediaCoverage(id)?.mediaRechecked, true)
      }
      await new LearningTools(runtime).result.execute(first ? f.result([f.first, f.second])
        : { ...f.result([f.second, f.first]), status: 'blocked' }, context(id))
    })
    await assert.rejects(runtime.run('reflector', signal()), /partial:/)
    const batch = runtime.ledger.pending('reflector')!
    assert.equal(runtime.ledger.profileBatches('reflector')[0].parked, false)
    assert.equal(await runtime.run('reflector', signal()), false)
    t.mock.timers.tick(3_600_000)
    runtime = new LearningRuntime(f.sessions, 'a')
    await assert.rejects(runtime.run('reflector', signal()), /blocked:/)
    assert.match(f.started[1].task!, /Focused media retry/)
    assert.match(f.started[1].task!, /"message":2,"offset":6,"limit":2/)
    assert.doesNotMatch(f.started[1].task!, /c2VjcmV0/)
    runtime = new LearningRuntime(f.sessions, 'a')
    const { ledger } = runtime
    const row = ledger.profileBatches('reflector')[0]
    assert.equal(row.mediaParked, true)
    assert.equal(row.parked, true)
    assert.ok(!JSON.stringify(row).includes(f.source.physicalId))
    assert.equal(ledger.batch(batch.id).retry?.attempts, 2)
    t.mock.timers.tick(7_200_000)
    assert.equal(await runtime.run('reflector', signal()), false)
    assert.equal(ledger.cursor(f.source), 0)
    f.messages.push({ role: 'user', content: 'later' })
    f.records.get(f.source.sessionId)!.lastActivityAt = new Date(Date.now() - 86_400_000).toISOString()
    f.onRun(async id => { await new LearningTools(runtime).result.execute({ status: 'no_change', summary: 'fully reviewed' }, context(id)) })
    await runtime.run('reflector', signal())
    assert.equal(ledger.cursor(f.source), 0)
    assert.equal(ledger.selectionCursor(f.source), 6)
    f.onRun(async id => {
      const tools = new LearningTools(runtime)
      const submit = () => tools.result.execute({ status: 'no_change', summary: 'fully reviewed' }, context(id))
      const path = `v:sessions/${f.source.physicalId}/overview`
      runtime.reportOverviewPage(id, path.replace('/overview', '/full'), 2, 14)
      runtime.reportOverviewPage(batch.attempts[0], path, 2, 14)
      await assert.rejects(submit(), /complete overview reads/)
      runtime.reportOverviewPage(id, path, 2, 9)
      runtime.reportOverviewPage(id, path, 12, 4)
      await assert.rejects(submit(), /complete overview reads/)
      runtime.reportOverviewPage(id, path, 11, 1)
      await submit()
    })
    const manualId = await runtime.run('reflector', signal(), undefined, undefined, undefined, true)
    assert.equal(runtime.mediaCoverage(String(manualId)), undefined)
    assert.doesNotMatch(f.started.at(-1)!.task!, /Focused media retry/)
    assert.equal(ledger.cursor(f.source), 6)
    assert.equal(ledger.batch(batch.id).mediaReview, undefined)
  })
})

test('rejects forged marker text, role, remote URL, wrong physical ID, out-of-range and nonpartial reports', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { ledger } = f.runtime
  const batch = ledger.create('reflector', [{ ...f.source, end: 2 }], [])
  const submit = f.start(batch.id, 'one')
  for (const items of [[], [f.first, f.first], [f.second], [{ ...f.first, message: 1 }], [{ ...f.first, physicalId: f.source.sessionId }],
    [{ ...f.second, message: 2 }], [{ ...f.first, kind: 'other' }], [{ ...f.first, extra: true }]]) {
    await assert.rejects(submit(f.result(items)))
  }
  for (const status of ['draft_only', 'no_change', 'applied']) await assert.rejects(submit({ ...f.result(), status }), /mediaGaps/)
  await assert.rejects(submit({ ...f.result(), mediaGaps: { items: [f.first] } }))
  await submit({ status: 'partial', summary: 'inline data omitted [object Object]' })
  ledger.complete(batch.id)
  assert.equal(ledger.batch(batch.id).mediaReview, undefined)
  const next = ledger.create('reflector', [{ ...f.source, offset: 2 }], [])
  const after = f.start(next.id, 'two')
  for (const item of [f.first, { ...f.second, message: 4 }, { ...f.first, message: 5 }]) await assert.rejects(after(f.result([item])))
  ledger.interrupt(next.id, 'stop')
  const other = ledger.create('encapsulator', [], [])
  await assert.rejects(f.start(other.id, 'three')(f.result()), /reflector/)
}))

for (const variation of ['different', 'pending', 'interrupted', 'progress', 'legacy']) {
  test(`media streak cannot survive ${variation}`, async () => withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const { ledger } = f.runtime
    const { id } = ledger.create('reflector', [f.source], [])
    await f.start(id, 'one')(f.result())
    ledger.complete(id)
    if (variation === 'interrupted') {
      f.start(id, 'aborted')
      ledger.interrupt(id, 'stopped')
    }
    const submit = f.start(id, 'two')
    if (variation === 'progress') {
      new LearningTools(f.runtime).appendLog({ who: 'user', what: 'new learning', summary: 'progress', origin: f.source.sessionId }, 'progress', context('two'))
    }
    const pendingCandidates = [{ path: 'topics/missing.md', correction: 'correct', conditions: 'if supported', action: 'save', evidence: [
      { sessionId: f.source.sessionId, physicalId: f.source.physicalId, offset: 0, end: 1 },
    ] }]
    await submit(variation === 'different' ? f.result([f.second]) : variation === 'legacy' ? { status: 'partial', summary: 'ordinary' }
      : variation === 'pending' ? { ...f.result(), pendingCandidates } : f.result())
    ledger.complete(id)
    assert.equal(ledger.pending('reflector', true)?.id, id)
    assert.equal(ledger.batch(id).mediaReviewRequired, true)
    assert.equal(ledger.cursor(f.source), 0)
    if (variation === 'pending') {
      assert.deepEqual(ledger.batch(id).pendingCandidates, pendingCandidates)
      assert.doesNotMatch(learningTask(ledger.batch(id)), /Focused media retry/)
    }
    if (variation === 'progress') assert.equal(ledger.batch(id).events.length, 1)
  }))
}

test('unresolved tool failure prevents media-only attestation but ordinary partial still works', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { ledger } = f.runtime
  const { id } = ledger.create('reflector', [f.source], [])
  await f.start(id, 'one')(f.result())
  ledger.complete(id)
  const history = f.sessions.getHistory.bind(f.sessions)
  f.sessions.getHistory = async (session, query) => session !== 'two' ? history(session, query) : { total: 2, messages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{"path":"v:memory/topics/missing.md"}' } }] },
    { role: 'tool', content: 'Error: failed read', tool_call_id: 'a' },
  ] }
  const submit = f.start(id, 'two')
  await assert.rejects(submit(f.result()), /Unresolved learning tool failure/)
  await submit({ status: 'partial', summary: 'failed read' })
  ledger.complete(id)
  assert.equal(ledger.batch(id).mediaReview, undefined)
  assert.equal(ledger.cursor(f.source), 0)
}))

test('no repeated parking from forged, stale, wrong-path or incomplete /full evidence; failed attempts release spans', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { runtime } = f
  const path = `v:sessions/${f.source.physicalId}/full`
  const { id } = runtime.ledger.create('reflector', [f.source], [])
  await f.start(id, 'older')(f.result())
  runtime.ledger.complete(id)
  let last = 'older'
  f.onRun(async attempt => {
    const submit = (args: Record<string, unknown>) => new LearningTools(runtime).result.execute(args, context(attempt))
    await assert.rejects(submit({ ...f.result(), mediaRechecked: true }))
    runtime.reportOverviewPage(last, path, 5, 2)
    runtime.reportOverviewPage(attempt, path + '?other', 5, 2)
    runtime.reportOverviewPage(attempt, path, -1, 100)
    runtime.reportOverviewPage(attempt, path, 5, 1.5)
    runtime.reportOverviewPage(attempt, path, 5, 1)
    runtime.reportOverviewPage(attempt, path, 5, 1)
    runtime.reportOverviewPage(attempt, path.replace('/full', '/overview'), 2, 14)
    assert.equal(runtime.mediaCoverage(attempt)?.mediaRechecked, false)
    await submit({ ...f.result(), summary: 'read /full completely: [object Object]' })
    last = attempt
  })
  await assert.rejects(runtime.run('reflector', signal()), /partial:/)
  assert.equal(runtime.mediaCoverage(last), undefined)
  assert.equal(runtime.ledger.profileBatches('reflector')[0].parked, false)
  assert.equal(runtime.ledger.cursor(f.source), 0)
  f.onRun(async attempt => {
    const submit = (args: Record<string, unknown>) => new LearningTools(runtime).result.execute(args, context(attempt))
    runtime.reportOverviewPage(attempt, path, 6, 1)
    assert.equal(runtime.mediaCoverage(attempt)?.mediaRechecked, false)
    await assert.rejects(submit({ status: 'no_change', summary: 'reviewed' }), /complete overview reads/)
    await submit({ status: 'partial', summary: 'ordinary partial' })
  })
  await assert.rejects(runtime.run('reflector', signal(), undefined, undefined, undefined, true), /partial:/)
  const restored = new LearningRuntime(f.sessions, 'a')
  restored.ledger.bind(id, 'manual')
  assert.throws(() => restored.ledger.propose(id, 'no_change', 'reviewed'), /complete overview reads/)
  assert.equal(restored.ledger.cursor(f.source), 0)
}))

test('empty overview needs no fabricated reads during media recovery', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  f.messages.splice(0, f.messages.length, { ...f.messages[1], name: '__work_realignment__' })
  const { runtime } = f
  const { id } = runtime.ledger.create('reflector', [{ ...f.source, end: 1 }], [])
  await f.start(id, 'older')(f.result([{ ...f.first, message: 1 }]))
  runtime.ledger.complete(id)
  f.onRun(async attempt => {
    assert.equal(runtime.mediaCoverage(attempt)?.overviewReviewed, true)
    assert.equal(runtime.mediaCoverage(attempt)?.mediaRechecked, false)
    await new LearningTools(runtime).result.execute({ status: 'no_change', summary: 'hidden only' }, context(attempt))
  })
  await runtime.run('reflector', signal())
  assert.equal(runtime.ledger.cursor(f.source), 1)
}))

for (const outcome of ['retained', 'superseded']) {
  test(`focused ask image retry after Wiki advancement (${outcome})`, async () => withTempWorkspace(async workspace => {
    const f = fixture(workspace), { runtime } = f
    const path = 'topics/diagnostic-correction.md', file = join(workspace, 'memory', path)
    const { physicalId, sessionId } = f.source
    f.messages[2].name = 'ask'
    const batch = runtime.ledger.create('reflector', [f.source], [])
    f.start(batch.id, 'one')
    const tools = new LearningTools(runtime)
    await tools.memory.execute({ action: 'save_wiki', path, revision: '', content: '# Diagnostic correction\nCheck the actual source.',
      summary: 'Check the source before drawing conclusions.', wikiEvidence: [{ sessionId, physicalId, offset: 0, end: 1 }] }, context('one'))
    await tools.result.execute(f.result([f.second]), context('one'))
    runtime.ledger.complete(batch.id)
    const original = await readFile(file, 'utf8'), current = original + '\nAdditional evidence.\n'
    await writeFile(file, current)
    const entry = { path: `memory/${path}`, outcome, priorRevision: fingerprint(original), currentRevision: fingerprint(current), reason: 'Reviewed later evidence.' }
    f.onRun(async attempt => {
      const ctx = context(attempt)
      runtime.reportOverviewPage(attempt, `v:sessions/${physicalId}/full`, 8, 2)
      const submit = () => tools.result.execute({ ...f.result([f.second]), artifactReconciliations: [entry] }, ctx)
      await assert.rejects(submit(), /fresh read_wiki/)
      await tools.memory.execute({ action: 'read_wiki', path }, ctx)
      for (const drift of [current + 'drift', original]) {
        await writeFile(file, drift)
        await assert.rejects(submit(), /changed after writing/)
      }
      await writeFile(file, current)
      await submit()
    })
    await assert.rejects(runtime.run('reflector', signal()), /partial:/)
    const ledger = new LearningRuntime(f.sessions, 'a').ledger
    const saved = ledger.batch(batch.id)
    assert.equal(ledger.profileBatches('reflector')[0].parked, outcome === 'retained')
    assert.equal(saved.attempts.length, 2)
    assert.equal(saved.artifacts[0].revision, entry.priorRevision)
    assert.deepEqual(saved.artifactReconciliations, [entry])
    assert.equal(await readFile(file, 'utf8'), current)
    assert.equal(saved.events.length, 1)
    assert.equal(ledger.cursor(f.source), 0)
  }))
}
