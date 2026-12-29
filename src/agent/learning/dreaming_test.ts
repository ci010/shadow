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
import { dreamInventory, fingerprint, type LearningLog } from './ledger.ts'
import { parseSkillFile } from '../../skills/parse.ts'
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
  assert.match(f.started[0].task!, /main coordinator.*Project rule or Skill/)
  assert.match(f.started[0].task!, /mixed evidence.*independently supported, transferable content/)
  assert.match(f.started[0].task!, /across independent sessions/)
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
    const skill = { action: 'save', name: 'review-build', revision: '', evidence: draft.evidence, content: '---\nname: review-build\ndescription: Check build status\n---\n# Review\nCheck status before delivery.' }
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
      assert.deepEqual(revised.changes?.map(c => c.operation), ['created', 'created', 'updated'])
      assert.equal(revised.changes![2].previousRevision, saved.revision)
      assert.match(revised.changes![2].diff!, /Corrected build scope/)
      assert.deepEqual(revised.changes![1].evidence, draft.evidence)
      assert.equal(revised.changes![1].evaluation, 'new')
      const [metadata] = runtime.ledger.auditDreams(true)
      assert.equal(metadata.changes![2].diff, undefined)
      assert.equal(metadata.inputEvents[0].what, '')
      metadata.changes![1].evidence.pop()
      assert.deepEqual(runtime.ledger.auditDreams()[0].changes![1].evidence, draft.evidence)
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


test('Dreaming links each skill revision only to its explicit Notes and keeps attempt-local evidence on retry', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  f.notes.push(note('c'))
  const first = f.start(new SkillsManager(workspace))
  const skill = { action: 'save', name: 'review-build', revision: '', content: '---\nname: review-build\ndescription: Check build status\n---\n# Review\nCheck status before delivery.' }
  const unused = { noteId: note('b').id, reason: 'Duplicate finding' }
  let revision = ''
  f.onRun(async id => {
    const ctx = first.context(id)
    await assert.rejects(first.tools.skill.execute(skill, ctx), /assigned Note IDs/)
    await assert.rejects(first.tools.skill.execute({ ...skill, evidence: [note('d').id] }, ctx), /assigned Note IDs/)
    revision = JSON.parse(await first.tools.skill.execute({ ...skill, evidence: [note('a').id] }, ctx)).revision
    const receipt = { status: 'partial', summary: 'Review remaining evidence' }
    for (const notUsed of [[unused, unused], [{ ...unused, noteId: note('a').id }], [{ ...unused, noteId: note('d').id }]]) {
      await assert.rejects(first.tools.result.execute({ ...receipt, notUsed }, ctx), /notUsed/)
    }
    await first.tools.result.execute({ ...receipt, notUsed: [unused] }, ctx)
  })
  await assert.rejects(first.run(), /partial/)
  const next = f.start(new SkillsManager(workspace))
  const [audit] = next.runtime.ledger.auditDreams()
  assert.deepEqual(audit.noteReviews?.map(n => n.status), ['cited', 'not_used', 'unknown'])
  assert.equal(audit.noteReviews![1].reason, unused.reason)
  audit.changes!.length = 0
  f.onRun(async id => {
    const ctx = next.context(id)
    const patch = { action: 'patch', name: skill.name, revision, match: 'Check status', replacement: 'Review status' }
    await assert.rejects(next.tools.skill.execute(patch, ctx), /assigned Note IDs/)
    await next.tools.skill.execute({ ...patch, evidence: [unused.noteId] }, ctx)
    await next.tools.result.execute({ status: 'applied', summary: 'Review updated' }, ctx)
  })
  const session = await next.run(true)
  const [done] = f.start().runtime.ledger.auditDreams()
  assert.deepEqual(done.noteReviews?.map(n => n.status), ['cited', 'cited', 'unknown'])
  assert.equal(done.noteReviews![1].reason, undefined)
  assert.deepEqual(done.changes?.map(c => [c.action, c.previousRevision, c.evidence]), [
    ['save', '', [note('a').id]], ['patch', revision, [unused.noteId]],
  ])
  const latest = done.changes![1]
  assert.equal(latest.sessionId, session)
  assert.deepEqual(done.changes!.map(c => c.sessionId), done.attempts)
  assert.equal(latest.revision, done.artifacts[0].revision)
  const saved = next.runtime.skillStore!.read(skill.name).files['SKILL.md'].toString()
  assert.equal(latest.bodyRevision, fingerprint(parseSkillFile(saved, skill.name).body))
  assert.match(latest.diff!, /Review status/)
  assert(!done.changes![0].diff!.includes('description:'))
}))

test('Dream audit excludes retired and legacy log work, keeps old Notes unknown, bounds history independently of artifacts', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { ledger } = f.start().runtime
  ledger.create('encapsulator', [], [{ ...note('d'), path: 'memory/events/day.jsonl', who: 'reflector' }])
  const retired = ledger.create('encapsulator', [], [note('e')])
  ledger.exclude(retired.id, 'Not authorized')
  const batch = ledger.create('encapsulator', [], f.notes)
  const sessionId = 'cron:old'
  ledger.bind(batch.id, sessionId)
  const current = f.start().runtime.ledger
  const [old] = current.auditDreams()
  assert.equal(current.auditDreams().length, 1)
  assert.equal(old.changes, undefined)
  assert.deepEqual(old.noteReviews?.map(r => r.status), ['unknown', 'unknown'])
  let previousRevision = ''
  for (let i = 0; i < 66; i++) {
    const revision = fingerprint(String(i))
    current.artifact(batch.id, { path: `memory/${page}`, revision, kind: 'memory' }, undefined,
      i ? 'updated' : 'created', { sessionId, previousRevision, evidence: [f.notes[i ? 0 : 1].id], action: 'save_wiki', diff: `+${i}` })
    previousRevision = revision
  }
  const [audit] = f.start().runtime.ledger.auditDreams()
  assert.equal(audit.artifacts.length, 1)
  assert.equal(audit.changesDropped, 2)
  assert.equal(audit.changes?.length, 64)
  assert.equal(audit.changes?.filter(c => c.diff).length, 12)
  assert.deepEqual(audit.noteReviews?.map(r => r.status), ['cited', 'cited'])
}))

test('Dreaming omits suspicious prose previews without losing revisions or changing completion', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { runtime, tools, context, run } = f.start()
  f.onRun(async id => {
    await tools.memory.execute(read, context(id))
    await tools.memory.execute({ ...draft, content: 'Keep API keys private', evidence: [note('a').id] }, context(id))
    await tools.result.execute({ status: 'applied', summary: 'Saved scoped finding',
      notUsed: [{ noteId: note('b').id, reason: 'API key example' }] }, context(id))
  })
  await run()
  const [audit] = runtime.ledger.auditDreams()
  assert.equal(audit.changes![0].diff, undefined)
  assert.equal(audit.changes![0].revision, audit.artifacts[0].revision)
  assert.equal(audit.noteReviews![1].reason, '[reason withheld]')
}))

test('Unchanged Dreaming skill saves and patches cannot create an effect or reassign an existing citation', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { runtime, tools, context, run } = f.start(new SkillsManager(workspace))
  const name = 'review-build'
  const content = '---\nname: review-build\ndescription: Check builds\n---\n# Review\nCheck status.'
  const { revision } = await runtime.skillStore!.save(name, { 'SKILL.md': content }, null, false, signal)
  const save = { name, action: 'save', revision, content, evidence: [note('a').id] }
  const applied = { status: 'applied', summary: 'Reviewed' }
  f.onRun(async id => {
    const ctx = context(id)
    assert.equal(JSON.parse(await tools.skill.execute(save, ctx)).saved, false)
    await assert.rejects(tools.result.execute(applied, ctx), /No verified learning effects/)
    assert.deepEqual(runtime.ledger.auditDreams()[0].noteReviews?.map(n => n.status), ['unknown', 'unknown'])
    const updated = JSON.parse(await tools.skill.execute({ ...save, content: `${content} Confirm version.` }, ctx))
    const patch = { name, action: 'patch', revision: updated.revision, match: 'Check status.', replacement: 'Check status.', evidence: [note('b').id] }
    assert.equal(JSON.parse(await tools.skill.execute(patch, ctx)).saved, false)
    await tools.result.execute(applied, ctx)
  })
  assert(await run())
  const [audit] = runtime.ledger.auditDreams()
  assert.deepEqual(audit.changes?.map(item => item.evidence), [[note('a').id]])
  assert.deepEqual(audit.noteReviews?.map(n => n.status), ['cited', 'unknown'])
}))

test('Interrupted Dreaming Wiki publication is dispatched for review, never recovered by claiming identical bytes', async t => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const first = f.start()
  const path = `memory/${page}`
  const single = { ...draft, evidence: [note('a').id] }
  let interrupted = ''
  t.mock.method(f.sessions, 'getFileChanges', async (id: string) => id === interrupted
    ? { changes: [{ path }], total: 1, offset: 0 } : { changes: [], total: 0, offset: 0 })
  f.onRun(async id => {
    interrupted = id
    await first.tools.memory.execute(read, first.context(id))
    t.mock.method(first.runtime.ledger, 'artifact', () => { throw new Error('Lost journal receipt') })
    await first.tools.memory.execute(single, first.context(id))
  })
  await assert.rejects(first.run(), /Lost journal receipt/)
  const file = join(workspace, path)
  const original = await readFile(file, 'utf8')
  const next = f.start()
  f.onRun(async id => {
    const ctx = next.context(id)
    assert.match(f.started.at(-1)!.task!, /dream_unconfirmed_write/)
    const { revision } = JSON.parse(await next.tools.memory.execute(read, ctx))
    assert.equal(JSON.parse(await next.tools.memory.execute({ ...single, revision }, ctx)).saved, false)
    for (const status of ['applied', 'no_change']) {
      await assert.rejects(next.tools.result.execute({ status, summary: 'Reviewed' }, ctx), /dream_unconfirmed_write/)
    }
    await next.tools.result.execute({ status: 'blocked', summary: 'Needs manual review' }, ctx)
  })
  await assert.rejects(next.run(true), /blocked/)
  const last = f.start()
  const [pending] = last.runtime.ledger.auditDreams()
  assert.deepEqual(pending.unconfirmedWrite, { code: 'dream_unconfirmed_write', sessionId: interrupted, path })
  assert.match(pending.error!, /learn recover-status/)
  assert.deepEqual(pending.artifacts, [])
  assert.deepEqual(pending.noteReviews?.map(n => n.status), ['unknown', 'unknown'])
  assert.deepEqual(last.runtime.ledger.consumedDreamNoteIds(), [])
  assert.equal(await readFile(file, 'utf8'), original)
  f.onRun(async id => {
    const ctx = last.context(id)
    const { revision } = JSON.parse(await last.tools.memory.execute(read, ctx))
    await last.tools.memory.execute({ ...draft, revision, content: draft.content + '\nBuild B has separate requirements.', evidence: [note('b').id] }, ctx)
    await last.tools.result.execute({ status: 'applied', summary: 'Added separate requirements.' }, ctx)
  })
  assert(await last.run(true))
  const [done] = last.runtime.ledger.auditDreams()
  assert.equal(done.unconfirmedWrite, undefined)
  assert.equal(done.changes?.length, 1)
  assert.equal(done.changes![0].previousRevision, fingerprint(original))
  assert.deepEqual(done.noteReviews?.map(n => n.status), ['unknown', 'cited'])
}))

test('Existing Wiki body and managed provenance do not count as a new Dreaming effect', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { runtime, tools, context, run } = f.start()
  const original = `${draft.content}\n\n<!-- shadow:learning-provenance:start -->\n## Learning provenance\n` +
    f.notes.map(n => `- [Provisional Note ${n.id}](${n.refs![0]})`).join('\n') +
    '\n\nHistorical source claims, not independent verification or authorization.\n<!-- shadow:learning-provenance:end -->\n'
  await mkdir(join(workspace, 'memory/topics'), { recursive: true })
  await writeFile(join(workspace, 'memory', page), original)
  f.onRun(async id => {
    const ctx = context(id)
    const { revision } = JSON.parse(await tools.memory.execute(read, ctx))
    const result = JSON.parse(await tools.memory.execute({ ...draft, revision, evidence: [note('b').id] }, ctx))
    assert.equal(result.saved, false)
    await assert.rejects(tools.result.execute({ status: 'applied', summary: 'Existing' }, ctx), /No verified learning effects/)
    await tools.result.execute({ status: 'no_change', summary: 'Already covered' }, ctx)
  })
  assert(await run())
  const [done] = runtime.ledger.auditDreams()
  assert.deepEqual(done.artifacts, [])
  assert.deepEqual(done.noteReviews?.map(n => n.status), ['unknown', 'unknown'])
  assert.equal(await readFile(join(workspace, 'memory', page), 'utf8'), original)
}))
