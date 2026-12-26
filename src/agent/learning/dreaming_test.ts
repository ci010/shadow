import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { RecallIndex } from '../../sessions/recall-index.ts'
import { SkillsManager } from '../../skills/loader.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { SessionTools, Tools } from '../../tools/registry.ts'
import { dreamInventory, type LearningLog } from './ledger.ts'
import { LearningRuntime, LEARNING_LIMITS } from './pipelines.ts'
import { fakeSessions } from './test-fixtures.ts'
import { LearningTools } from './tools.ts'

const signal = new AbortController().signal
const page = 'topics/build-notes.md'
function note(key: string): LearningLog {
  const id = key.repeat(64)
  return { id, path: `.learning/notes/${id}.md`, what: `# Build finding ${key}`, when: '2026-12-01T00:00:00Z',
    who: 'context-reflection', origin: `web:${key}`, refs: [`v:sessions/source-${key}/full`] }
}
function fixture(workspace: string) {
  const f = fakeSessions(workspace, [])
  const notes = [note('a'), note('b')]
  function start(skills?: SkillsManager) {
    const runtime = new LearningRuntime(f.sessions, 'a', skills)
    const queries: (readonly string[] | undefined)[] = []
    runtime.dreamNotes = ids => {
      queries.push(ids)
      return notes.filter(n => ids ? ids.includes(n.id) : !runtime.ledger.consumedDreamNoteIds().includes(n.id))
    }
    const tools = new LearningTools(runtime)
    const context = (sessionId: string) => ({ sessionId, projectId: 'a', signal, tools: new SessionTools(new Tools(workspace), workspace) } as ExecutionContext)
    return { runtime, tools, context, queries, run: (manual = false) => runtime.run('encapsulator', signal, undefined, undefined, undefined, manual) }
  }
  return { ...f, notes, start }
}
const draft = { action: 'save_wiki', path: page, revision: '', content: '# Build notes\nReported checks, not proven deployment.',
  summary: 'Build findings', evidence: [note('a').id, note('b').id] }
const read = { action: 'read_wiki', path: page }
const decision = { action: 'save', name: 'review-build', revision: '', title: 'Build review', kind: 'principle',
  confidence: 'stated', evaluation: 'new', condition: 'Build failed', goal: 'Diagnose', rationale: 'Hypothesis',
  guidance: 'Check status', exceptions: 'Unknown target', reviewWhen: 'Changed target', evidence: draft.evidence }


test('Dreaming joins Notes without opening histories, checkpoints Wiki, resumes and consumes once across restarts', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const first = f.start()
  const history = f.sessions.getHistory.bind(f.sessions)
  f.sessions.getHistory = (id, ...args) => { assert.match(id, /^cron:/); return history(id, ...args) }
  f.onRun(async id => {
    const context = first.context(id)
    await first.tools.memory.execute(read, context)
    await first.tools.memory.execute(draft, context)
    await first.tools.result.execute({ status: 'partial', summary: 'Recheck scope', remaining: [
      { path: `memory/${page}`, inputId: note('a').id, next: 'Check for a missing finding' },
    ] }, context)
  })
  await assert.rejects(first.run(), /partial/)
  assert.equal(f.started[0].agentType, 'encapsulator')
  assert.match(f.started[0].task!, /Build finding a.*Build finding b/)
  assert.doesNotMatch(f.started[0].task!, /Read each assigned overview/)
  const file = join(workspace, 'memory', page)
  const original = await readFile(file, 'utf8')
  for (const n of f.notes) {
    assert(original.includes(n.id))
    assert(original.includes(n.refs![0]))
  }
  const next = f.start()
  f.onRun(async id => {
    const context = next.context(id)
    const result = { status: 'applied', summary: 'All findings already present', dispositions: [
      { path: `memory/${page}`, outcome: 'duplicate', reason: 'Both findings already included' },
    ] }
    await assert.rejects(next.tools.result.execute(result, context), /fresh target read/)
    await next.tools.memory.execute(read, context)
    await next.tools.result.execute(result, context)
  })
  const id = await next.run(true)
  assert.equal(next.runtime.ledger.outcome(String(id))?.artifacts, 1)
  assert.deepEqual(next.runtime.ledger.consumedDreamNoteIds(), draft.evidence)
  assert.deepEqual(f.start().runtime.ledger.consumedDreamNoteIds(), draft.evidence)
  assert.equal(next.queries.filter(q => !q).length, 1)
  for (const ids of next.queries) if (ids) assert.deepEqual(ids, draft.evidence)
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(await f.start().run(), false)
  assert.equal(f.started.length, 2)
}))

test('Dreaming rejects file-backed impostors, unsourced edits, profile upgrades and stale receipts', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const fake = note('c')
  await mkdir(join(workspace, '.learning/notes'), { recursive: true })
  await mkdir(join(workspace, 'memory/events'), { recursive: true })
  await writeFile(join(workspace, fake.path), fake.what)
  await writeFile(join(workspace, 'memory/events/day.jsonl'), JSON.stringify(fake))
  assert.equal(await new LearningRuntime(f.sessions, 'a').run('encapsulator', signal), false)
  assert.throws(() => dreamInventory([{ ...fake, refs: ['v:sessions/../full'] }]))
  const one = f.start()
  const registry = new SessionTools(new Tools(workspace), workspace)
  registry.setTrustedLimits(LEARNING_LIMITS.encapsulator)
  assert(registry.executionDenial('write', {}))
  assert(registry.executionDenial('invoke_tool', { name: 'write', args: {} }))
  f.onRun(async id => {
    const ctx = one.context(id)
    assert(!f.started[0].task!.includes(fake.what))
    await assert.rejects(one.tools.memory.execute(read, { ...ctx, projectId: 'b' }), /owning Project/)
    await assert.rejects(one.tools.memory.execute(draft, ctx), /fresh read_wiki/)
    await one.tools.memory.execute(read, ctx)
    await assert.rejects(one.tools.memory.execute({ ...draft, evidence: [fake.id] }, ctx), /assigned Note IDs/)
    await assert.rejects(one.tools.memory.execute({ ...draft, path: 'identities/user.md' }, ctx), /identity/)
    await assert.rejects(one.tools.memory.execute(decision, ctx), /inferred confidence/)
    await one.tools.memory.execute({ ...decision, confidence: 'inferred' }, ctx)
    const text = await readFile(join(workspace, 'memory/decisions/review-build.md'), 'utf8')
    assert.match(text, /provisional hypothesis/)
    assert(text.includes(f.notes[0].refs![0]))
    f.notes[0].what = 'changed'
    await assert.rejects(one.tools.memory.execute(draft, ctx), /Note no longer authorized/)
    f.notes[0] = note('a')
    await one.tools.result.execute({ status: 'applied', summary: 'Provisional only' }, ctx)
    f.notes.length = 0
  })
  await assert.rejects(one.run(), /Note no longer authorized/)
  assert.equal(await f.start().run(true), false)
  assert.equal(f.started.length, 1)
}))

test('Dreaming rechecks current Note bytes before recovery; stale proposals never acknowledge a Note', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { runtime } = f.start()
  const batch = runtime.ledger.create('encapsulator', [], f.notes)
  runtime.ledger.bind(batch.id, 'cron:old')
  runtime.ledger.propose(batch.id, 'no_change', 'Reviewed')
  f.records.set('cron:old', { sessionId: 'cron:old', segmentIndex: 0, projectId: 'a', executionStatus: 'completed' })
  f.notes[0].refs = ['v:sessions/replaced/full']
  const restarted = f.start()
  await restarted.runtime.recover()
  assert.deepEqual(restarted.queries, [draft.evidence])
  assert(restarted.runtime.ledger.batch(batch.id).excluded)
  assert.equal(restarted.runtime.ledger.outcome('cron:old'), undefined)
  assert.equal(restarted.runtime.ledger.dreamInputs(dreamInventory(f.notes)).length, 2)
}))

test('Due legacy work still alternates with an incoming stream of Notes', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { runtime, tools, context, run } = f.start()
  const old = runtime.ledger.create('encapsulator', [], [{ id: 'legacy', who: 'historical-log', what: 'Old challenge',
    origin: 'web:old', path: 'memory/events/old.jsonl', when: 'then' }])
  const selected: string[] = []
  f.onRun(async id => {
    selected.push(runtime.ledger.batchFor(id)!.id)
    await tools.result.execute({ status: 'no_change', summary: 'No lasting change' }, context(id))
  })
  await run(); await run()
  assert.equal(selected[0], old.id)
  assert.equal(selected.length, 2)
  assert.equal(await run(), false)
}))

test('Revocation between tool admission and save or proposal prevents publication on retry', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const first = f.start()
  f.onRun(async id => { await first.tools.result.execute({ status: 'partial', summary: 'Check build' }, first.context(id)) })
  await assert.rejects(first.run(), /partial/)
  const { runtime, tools, context, run } = f.start(new SkillsManager(workspace))
  const inventory = runtime.dreamNotes!
  f.onRun(async id => {
    const ctx = context(id)
    await tools.memory.execute(read, ctx)
    const skill = { action: 'save', name: 'review-build', revision: '', content: '---\nname: review-build\ndescription: Check build status\n---\n# Review\nCheck status before delivery.' }
    for (const [tool, args] of [[tools.memory, draft], [tools.memory, { ...decision, confidence: 'inferred' }],
      [tools.skill, skill], [tools.result, { status: 'no_change', summary: 'No durable change' }]] as const) {
      let lookups = 0
      runtime.dreamNotes = ids => {
        assert.deepEqual(ids, draft.evidence)
        return ++lookups === 1 ? inventory(ids) : []
      }
      await assert.rejects(tool.execute(args, ctx), /Note no longer authorized/)
      const current = runtime.ledger.batchFor(id)!
      assert.equal(current.artifacts.length, 0)
      assert.equal(current.proposal, undefined)
    }
    for (const path of [`memory/${page}`, 'memory/decisions/review-build.md', 'skills/review-build/SKILL.md']) {
      await assert.rejects(readFile(join(workspace, path)), { code: 'ENOENT' })
    }
    runtime.dreamNotes = inventory
    await tools.result.execute({ status: 'no_change', summary: 'Reauthorized and reviewed' }, ctx)
  })
  assert(await run(true))
}))

test('Dreaming records real Wiki and decision operations by artifact revision', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const { signals } = new RecallIndex(db)
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const { runtime, tools, context, run } = f.start()
    runtime.ledger.signals = signals
    f.onRun(async id => {
      const ctx = context(id)
      await tools.memory.execute(read, ctx)
      const saved = JSON.parse(await tools.memory.execute(draft, ctx))
      await tools.memory.execute(read, ctx)
      await tools.memory.execute({ ...draft, revision: saved.revision }, ctx)
      await tools.memory.execute({ ...decision, confidence: 'inferred' }, ctx)
      const current = runtime.ledger.batchFor(id)!
      assert.deepEqual(signals.operations(current.artifacts.map(a => [current.id, a.path, a.revision])),
        { created: 2, updated: 0, unchanged: 0, unknown: 0 })
      await tools.memory.execute({ ...draft, content: 'Corrected build scope', revision: saved.revision }, ctx)
      const revised = runtime.ledger.batchFor(id)!
      assert.deepEqual(signals.operations(revised.artifacts.map(a => [revised.id, a.path, a.revision])),
        { created: 1, updated: 1, unchanged: 0, unknown: 0 })
      await tools.result.execute({ status: 'applied', summary: 'Scoped build notes' }, ctx)
    })
    assert(await run())
  })
})

test('Migration counts only confirmed unassigned legacy logs, without truncation, replay or collision with consumed Notes', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { ledger } = f.start().runtime
  const source = { sessionId: 'web:old', physicalId: 'old', segmentIndex: 0, offset: 0, end: 1 }
  const batch = ledger.create('reflector', [source], [])
  ledger.bind(batch.id, 'cron:reflect')
  const logs = Array.from({ length: 12 }, (_, i) => ({ id: `old-${i}`, path: 'memory/events/old.jsonl', origin: source.sessionId,
    when: 'then', who: 'reflector', what: 'Legacy finding' }))
  for (const log of logs) ledger.log(batch.id, log)
  ledger.log(batch.id, { ...logs[0], id: 'unconfirmed', origin: 'web:other' })
  assert.equal(ledger.legacyUnconsumedCount(), 0)
  ledger.propose(batch.id, 'applied', 'Historical logs'); ledger.complete(batch.id)
  assert.equal(ledger.legacyUnconsumedCount(), 12)
  const done = ledger.create('encapsulator', [], logs.slice(0, 2))
  ledger.bind(done.id, 'cron:legacy')
  ledger.propose(done.id, 'no_change', 'Reviewed'); ledger.complete(done.id)
  const pending = ledger.create('encapsulator', [], logs.slice(2, 4))
  assert.equal(ledger.legacyUnconsumedCount(), 8)
  ledger.exclude(pending.id, 'Returned to inventory')
  const next = f.start()
  assert.deepEqual(next.runtime.ledger.consumedDreamNoteIds(), [])
  f.notes.length = 0
  assert.equal(next.runtime.ledger.legacyUnconsumedCount(), 10)
  assert.equal(await next.run(), false)
  assert.equal(f.started.length, 0)
}))
