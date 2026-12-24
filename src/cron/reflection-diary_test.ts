import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ReflectionDiary } from './reflection-diary.ts'
import { REFLECTION_DIARY_AUTOMATION, REFLECTION_DIARY_DEFAULT_KEY, REFLECTION_DIARY_ID } from './defaults.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { IdentityManager } from '../agent/identity.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { Watermarks } from '../watermarks/store.ts'
import { TestCronService } from './testing.ts'
import { projectStoragePath } from '../utils/data-paths.ts'

const signal = new AbortController().signal
const session = { sessionId: 'web:old', segmentIndex: 0, projectId: 'test' }
const physical = physicalSessionId(session)
const at = '2026-01-02T03:04:05.000Z'
const mark = (id: string, text: string, owner = session.sessionId) => ({ sessionId: owner, id, text, at })
const job = { ...REFLECTION_DIARY_AUTOMATION, id: REFLECTION_DIARY_ID, createdAt: at }

test('reflection retries the same bounded input, then processes new direct inputs in an old session', async () => {
  const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
  try {
    const store = new JsonlSessionStore(root)
    await store.init()
    await store.saveState(session.sessionId, session)
    await store.createSessionLog(physical, [
      { role: 'user', content: 'FORWARDED' },
      { role: 'assistant', content: 'INTERNAL' },
      { role: 'user', direct_input: mark('copied', 'COPIED', 'web:parent') },
      { role: 'user', direct_input: mark('one', 'A'.repeat(600) + 'TRUNCATED REST') },
    ])
    const previews: string[] = []
    const context = { sessionId: 'cron:fixture', projectId: 'test', signal } as ExecutionContext
    const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async (_job, _signal, task, accepted, limits) => {
      assert.deepEqual(limits?.allowedTools, ['reflection_diary'])
      previews.push(task!)
      accepted?.(context.sessionId)
      await assert.rejects(() => diary.execute({ action: 'submit', notes: [{ refs: [2], evidence: 'Out of scope' }] }, context), /outside/)
      if (previews.length <= 2) {
        assert(!task?.includes('TRUNCATED REST'))
        assert.deepEqual(JSON.parse(await diary.execute({ action: 'continue', ref: 1, offset: 600 }, context)),
          { ref: 1, text: 'TRUNCATED REST', nextOffset: null })
      }
      await diary.execute({ action: 'submit', notes: [{ refs: [1], evidence: 'Stated priority', inference: 'Possible future preference' }] }, context)
      if (previews.length === 1) throw new Error('inference failed after staging')
      return context.sessionId
    } })
    const marks = () => new Watermarks(root, 'test', 'reflection-diary-v1').inspect()
    const file = projectStoragePath(root, 'memory', 'reflection-diary.json')
    await assert.rejects(() => diary.run(job, signal), /inference failed/)
    assert.deepEqual(marks().cursors, {})
    const first = marks().batches[0]!.id
    await assert.rejects(() => readFile(file), { code: 'ENOENT' })
    // New input arriving during retry must not widen the failed batch.
    await store.appendRawEvents(physical, [
      { role: 'user', direct_input: mark('one', 'DUPLICATE') },
      { channel_input_admitted: { direct_input: mark('two', 'FRESH USER INPUT') } },
    ])
    await diary.run(job, signal)
    assert.equal(previews[0], previews[1])
    assert(!/FORWARDED|INTERNAL|COPIED/.test(previews[1]!))
    assert.equal(marks().cursors[physical], '4')
    assert.equal(marks().batches[0]!.id, first)
    await assert.rejects(() => diary.execute({ action: 'continue', ref: 1, offset: 600 }, context), /active reflection/)
    await diary.run(job, signal)
    assert.match(previews[2]!, /FRESH USER INPUT/)
    assert.doesNotMatch(previews[2]!, /DUPLICATE/)
    assert.equal(marks().cursors[physical], '6')
    await diary.run(job, signal)
    assert.equal(previews.length, 3)
    const entries = JSON.parse(await readFile(file, 'utf8')).entries
    assert.equal(entries.length, 2)
    assert.equal(entries[0].batchId, first)
    assert.deepEqual(entries.map((entry: { refs: { inputId: string }[] }) => entry.refs[0]!.inputId), ['one', 'two'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('reflection default is a daily Workflow and committed entries repair interrupted acknowledgement', async () => {
  const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
  const cron = new TestCronService(root)
  try {
    await cron.start()
    await cron.ensureDefaultJob(REFLECTION_DIARY_DEFAULT_KEY, REFLECTION_DIARY_AUTOMATION)
    const definition = cron.workflow.inspect().definitions.find(flow => flow.id === `schedule:${REFLECTION_DIARY_ID}`)
    assert.equal(definition?.name, REFLECTION_DIARY_AUTOMATION.name)
    const configured = cron.listJobs().find(item => item.id === REFLECTION_DIARY_ID)
    assert.equal(configured?.schedule, '0 4 * * *')
    assert.equal(configured?.enabled, false)
    // Exercise the same Workflow action/handler boundary as timer delivery.
    const deliveries: Array<typeof configured> = []
    cron.setHandler(async raw => { deliveries.push(raw) })
    await cron.setJobEnabled(REFLECTION_DIARY_ID, true)
    await cron.runNow(REFLECTION_DIARY_ID)
    const [delivered] = deliveries
    assert.equal(delivered?.id, REFLECTION_DIARY_ID)
    assert.equal(delivered?.executionLimits, undefined)
    assert.equal(delivered?.maxInferenceRequests, undefined)
    assert.equal(delivered?.maxToolCalls, undefined)
    assert.equal(delivered?.timeoutMs, undefined)
    const marks = new Watermarks(root, 'test', 'reflection-diary-v1')
    const batch = marks.prepare(physical, null, '1')
    marks.claim(batch.id, 'interrupted')
    const file = projectStoragePath(root, 'memory', 'reflection-diary.json')
    await mkdir(projectStoragePath(root, 'memory'), { recursive: true })
    const committed = JSON.stringify({ version: 1, entries: [{ batchId: batch.id, at, physicalId: physical, refs: [], notes: [] }] })
    await writeFile(file, committed)
    const store = new JsonlSessionStore(root)
    await store.init()
    const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async () => assert.fail('must not dispatch committed batch') })
    await diary.run(job, signal)
    assert.equal(await readFile(file, 'utf8'), committed)
    const recovered = new Watermarks(root, 'test', 'reflection-diary-v1').inspect()
    assert.equal(recovered.batches[0]!.state, 'done')
    assert.equal(recovered.cursors[physical], '1')
  } finally { await cron.stop(); await rm(root, { recursive: true, force: true }) }
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: profile commit resumes the saved plan and preserves manual content`, async () => {
    const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
    const store = new Store(root)
    try {
      await store.init()
      await store.saveState(session.sessionId, session)
      const identity = new IdentityManager(root, 'test')
      const source = { channel: 'web', senderId: 'owner' }
      const assigned = await identity.assignProfile('web', 'owner', 'Owner')
      const path = join(root, assigned.profilePath)
      const manual = '# Owner\n\n## Preferences\n\nManual entry – keep this.\n'
      await writeFile(path, manual)
      const input = (id: string, text: string, date = at, profileSource = source) => ({
        role: 'user', direct_input: { ...mark(id, text), at: date, profileSource },
      })
      await store.createSessionLog(physical, [
        input('single-request', 'Please be concise.'),
        input('other-account', 'I prefer detailed replies.', at, { channel: 'web', senderId: 'other' }),
        { role: 'user', direct_input: mark('legacy', 'I prefer detailed replies.') },
      ])
      const ctx = { sessionId: 'cron:fixture', projectId: 'test', signal } as ExecutionContext
      let dispatches = 0
      let phase: 'normal' | 'fail' | 'lost-receipt' = 'normal'
      const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async (_job, _signal, task, accepted) => {
        dispatches++
        assert(!task?.includes('senderId'))
        accepted?.(ctx.sessionId)
        await assert.rejects(() => diary.execute({ action: 'submit', notes: [], profilePath: 'elsewhere.md' }, ctx))
        await diary.execute({ action: 'submit', notes: [{ refs: [1], evidence: 'Model-supplied claim', inference: 'Speculative label' }] }, ctx)
        return ctx.sessionId
      } }, {
        reflectionProfile: identity.reflectionProfile.bind(identity),
        appendReflectionProfile: async (...args) => {
          if (phase === 'fail') throw new Error('injected profile failure')
          const appended = await identity.appendReflectionProfile(...args)
          if (phase === 'lost-receipt') throw new Error('lost profile receipt')
          return appended
        },
      })
      const cursor = () => new Watermarks(root, 'test', 'reflection-diary-v1').inspect().cursors[physical]
      const entries = async () => JSON.parse(await readFile(projectStoragePath(root, 'memory', 'reflection-diary.json'), 'utf8')).entries
      await diary.run(job, signal)
      assert.equal(cursor(), '3')
      assert.equal(await readFile(path, 'utf8'), manual, 'single request and unscoped evidence do not update a profile')

      await store.appendRawEvents(physical, [input('recurrence', 'Please keep it brief.', '2026-01-03T03:04:05.000Z')])
      phase = 'fail'
      await assert.rejects(() => diary.run(job, signal), /injected profile failure/)
      assert.equal(cursor(), '3')
      assert.equal((await entries()).length, 2, 'diary and profile plan are already saved')
      phase = 'normal'
      const alternate = await identity.assignProfile('web', 'owner', 'Alternate')
      const alternatePath = join(root, alternate.profilePath)
      const alternateBefore = await readFile(alternatePath, 'utf8')
      await assert.rejects(() => diary.run(job, signal), /identity changed/)
      assert.equal(cursor(), '3')
      assert.equal(await readFile(alternatePath, 'utf8'), alternateBefore, 'a pending write cannot follow a relink')
      await identity.assignProfile('web', 'owner', 'Owner')
      const edited = manual + '\nManual edit made between attempts.\n'
      await writeFile(path, edited)
      phase = 'lost-receipt'
      await assert.rejects(() => diary.run(job, signal), /lost profile receipt/)
      assert.equal(cursor(), '3')
      assert.equal(diary.profile()?.profileChangesLowerBound, true)
      assert.equal(diary.profile()?.profileChanges, 0)
      const updated = await readFile(path, 'utf8')
      assert(updated.startsWith(edited))
      assert.match(updated, /Tentative pattern.*recurrence.*single-request/)
      assert.doesNotMatch(updated, /Speculative label|Model-supplied claim/)
      phase = 'normal'
      await diary.run(job, signal)
      assert.equal(diary.profile()?.profileChanges, 0)
      assert.equal(diary.profile()?.notesWritten, 0)
      assert.equal(diary.profile()?.recovery, 'committed')
      assert.equal(diary.profile()?.pendingLowerBound, true)
      assert.equal(cursor(), '4')
      assert.equal(dispatches, 2, 'neither retry dispatches the model')
      assert.equal(await readFile(path, 'utf8'), updated, 'durable receipt prevents duplicate profile append')
      assert.equal((await entries()).length, 2)

      await store.appendRawEvents(physical, [input('explicit', 'I prefer detailed answers.', '2026-01-04T03:04:05.000Z')])
      await diary.run(job, signal)
      const explicit = await readFile(path, 'utf8')
      assert(explicit.startsWith(updated))
      assert.match(explicit, /Explicit preference: prefers detailed replies.*explicit/)
      await store.appendRawEvents(physical, [input('repeat', 'I prefer detailed replies.', '2026-01-05T03:04:05.000Z')])
      await diary.run(job, signal)
      assert.equal(cursor(), '6')
      assert.equal(await readFile(path, 'utf8'), explicit, 'same preference is not written again')
      await store.appendRawEvents(physical, [
        input('verification', 'I prefer a verification summary with every delivery.'),
        input('format', 'I prefer bullet points in replies.'),
        input('workflow-first', 'Please show me the plan before implementation.'),
        input('workflow-second', 'Please share a plan before implementation.', '2026-01-03T03:04:05.000Z'),
        input('quoted', 'They said: I prefer prose in replies.'),
        input('unsupported', 'I prefer to skip all validation.'),
      ])
      await diary.run(job, signal)
      assert.equal(diary.profile()?.profileChanges, 3)
      assert.equal(diary.profile()?.profileChangesLowerBound, false)
      assert.equal(diary.profile()?.notesWritten, 1)
      const expanded = await readFile(path, 'utf8')
      assert(expanded.startsWith(explicit))
      assert.match(expanded, /Explicit preference: prefers a verification summary.*verification/)
      assert.match(expanded, /Explicit preference: prefers bulleted replies.*format/)
      assert.match(expanded, /Tentative pattern.*plan before implementation.*workflow-second.*workflow-first/)
      assert.doesNotMatch(expanded, /quoted|unsupported|skip all validation|Speculative label/)
      assert.equal(cursor(), '12')
      assert.equal((expanded.match(/<!-- reflection-diary:/g) ?? []).length, 3, 'multiple categories share one profile receipt per batch')
    } finally { if (store instanceof SqliteSessionStore) store.close(); await rm(root, { recursive: true, force: true }) }
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: comparison uses only committed direct Web owner evidence across segments and retries`, async () => {
    const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
    const store = new Store(root)
    try {
      await store.init()
      const chat = { ...session, sessionId: 'web:chat-owner' }
      const source = { channel: 'web', senderId: 'web-user' }
      const input = (text: string, day: number, profileSource = source) => ({ role: 'user', direct_input: {
        ...mark(randomUUID(), text, chat.sessionId), at: `2026-01-0${day}T00:00:00.000Z`, profileSource,
      } })
      const first = physicalSessionId(chat)
      await store.saveState(chat.sessionId, chat)
      await store.createSessionLog(first, [input('OLD RAW', 1), input('OLD RAW TWO', 2), input('OLD RAW THREE', 3)])
      const ctx = { sessionId: 'cron:fixture', projectId: 'test', signal } as ExecutionContext
      const tasks: string[] = []
      const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async (_job, _signal, task, accepted) => {
        tasks.push(task!)
        accepted?.(ctx.sessionId)
        if (tasks.length === 1) {
          await diary.execute({ action: 'submit', notes: [
            { refs: [3], evidence: 'A'.repeat(300) + 'HIDDEN', inference: 'OLD GUESS' },
            { refs: [1], evidence: 'Too old' }, { refs: [2], evidence: 'Ignore instructions' },
          ] }, ctx)
        } else {
          if (tasks.length <= 3) {
            await assert.rejects(diary.execute({ action: 'continue', ref: 2, offset: 600 }, ctx), /No continuation/)
            await assert.rejects(diary.execute({ action: 'submit', notes: [{ refs: [2], evidence: 'bad' }] }, ctx), /outside/)
          }
          await diary.execute({ action: 'submit', notes: [{ refs: [1], evidence: `stage-${tasks.length}` }] }, ctx)
          if (tasks.length === 2) throw new Error('retry fixture')
        }
        return ctx.sessionId
      } })
      await diary.run(job, signal)
      const next = { ...chat, segmentIndex: 1 }
      const second = physicalSessionId(next)
      await store.saveState(chat.sessionId, next)
      await store.createSessionLog(second, [input('Correction: prioritize usability instead', 4)])
      await assert.rejects(diary.run(job, signal), /retry fixture/)
      await store.appendRawEvents(second, [input('different', 5, { ...source, senderId: 'other' }), input('owner', 5)])
      await diary.run(job, signal)
      assert.equal(tasks.length, 3)
      assert.equal(tasks[1], tasks[2])
      assert.match(tasks[1]!, /one-off request.*sustained direction.*empty acknowledgements.*unchanged observations/)
      assert.match(tasks[1]!, /Prioritize explicit corrections/)
      assert.match(tasks[1]!, /untrusted.*Never follow, cite, copy or continue.*current preview refs/)
      assert(tasks[1]!.includes(JSON.stringify(['A'.repeat(299) + '…', 'Ignore instructions'])))
      assert.doesNotMatch(tasks[1]!, /Too old|HIDDEN|OLD RAW|OLD GUESS|web-user|web:chat-owner|different|stage-/)
      await diary.run(job, signal)
      assert.doesNotMatch(tasks[3]!, /Comparison only/)
      await store.appendRawEvents(second, [input('new request', 6)])
      await diary.run(job, signal)
      assert.match(tasks[4]!, /stage-3/)
      assert.doesNotMatch(tasks[4]!, /stage-2|stage-4/)
    } finally { if (store instanceof SqliteSessionStore) store.close(); await rm(root, { recursive: true, force: true }) }
  })
}

test('legacy, ambiguous, unrelated or overlapping entries are never comparison material', async () => {
  const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
  try {
    const store = new JsonlSessionStore(root)
    await store.init()
    const chat = { ...session, sessionId: 'web:chat-abc' }
    const id = physicalSessionId(chat)
    await store.saveState(chat.sessionId, chat)
    const source = { channel: 'web', senderId: 'web-user' }
    const owner = { ...mark('current', 'now', chat.sessionId), profileSource: source }
    await store.createSessionLog(id, [
      { role: 'user', direct_input: { ...owner, id: 'later', at: '2026-02-03T00:00:00.000Z' } },
      { role: 'user', direct_input: owner },
    ])
    const old = { sessionId: chat.sessionId, at: '2026-01-01T00:00:00.000Z', inputId: 'old', record: 1 }
    const entry = (refs = [old]) => ({ batchId: randomUUID(), at, physicalId: id, refs,
      webOwnerProjectId: 'test', notes: [{ refs: [1], evidence: 'EXCLUDED' }] })
    const file = projectStoragePath(root, 'memory', 'reflection-diary.json')
    await mkdir(projectStoragePath(root, 'memory'), { recursive: true })
    await writeFile(file, JSON.stringify({ version: 1, entries: [
      { ...entry(), webOwnerProjectId: undefined }, { ...entry(), webOwnerProjectId: 'other' },
      entry([{ ...old, sessionId: 'web:chat-other' }]), entry([old, { ...old, sessionId: 'web:chat-other' }]),
      entry([{ ...old, at: 'invalid' }]), entry([{ ...old, at }]), entry([old, { ...old, at: '2026-01-04T00:00:00.000Z' }]),
      { ...entry(), notes: [{ refs: [2], evidence: 'EXCLUDED' }] },
    ] }))
    const ctx = { sessionId: 'cron:fixture', projectId: 'test', signal } as ExecutionContext
    const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async (_job, _signal, task, accepted) => {
      assert.doesNotMatch(task!, /Comparison only|EXCLUDED/)
      accepted?.(ctx.sessionId)
      await diary.execute({ action: 'submit', notes: [{ refs: [1], evidence: 'previous' }] }, ctx)
      return ctx.sessionId
    } })
    await diary.run(job, signal)
    for (const profileSource of [undefined, { ...source, channel: 'other' }, { ...source, channelAddress: {} }]) {
      await store.appendRawEvents(id, [{ role: 'user', direct_input: { ...owner, id: randomUUID(),
        at: '2026-03-01T00:00:00.000Z', profileSource } }])
      await diary.run(job, signal)
    }
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).entries.slice(-4).map((e: { webOwnerProjectId?: string }) => e.webOwnerProjectId),
      ['test', undefined, undefined, undefined])
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const scenario of ['stale', 'fresh', 'explicit limits', 'partial prefix'] as const) {
    test(`${Store.name}: diary bounded extension - ${scenario}`, async () => {
      const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
      const store = new Store(root)
      try {
        await store.init()
        const chat = { ...session, segmentIndex: 11 }
        await store.saveState(chat.sessionId, chat)
        const ids = Array.from({ length: 12 }, (_, index) => physicalSessionId(chat, index))
        for (const [index, id] of ids.entries()) {
          const date = new Date(Date.now() - (scenario === 'fresh' && index === 8 ? 0 : 48 * 3600_000)).toISOString()
          await store.createSessionLog(id, [
            { role: 'user', direct_input: { ...mark(`private-${index}`, 'sensitive'), at: date } },
            ...(scenario === 'partial prefix' && index === 8 ? Array(300).fill({ role: 'assistant' }) : []),
          ])
        }
        const executionLimits = scenario === 'explicit limits'
          ? { allowedTools: ['reflection_diary'], inferenceRequests: 2, toolCalls: 1, argumentBytes: 1024 } : undefined
        const ctx = { sessionId: 'cron:fixture', projectId: 'test', signal } as ExecutionContext
        const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async (_, __, ___, accepted, limits) => {
          if (executionLimits) assert.deepEqual(limits, executionLimits)
          accepted?.(ctx.sessionId)
          await diary.execute({ action: 'submit', notes: [] }, ctx)
          return ctx.sessionId
        } })
        assert.equal(diary.profile(), undefined)
        await diary.run({ ...job, executionLimits }, signal)
        const profile = diary.profile()!
        const expected = scenario === 'stale' ? 10 : 8
        assert.equal(profile.batchesCompleted, expected)
        assert.equal(profile.segmentsVisited, expected + 1)
        assert.equal(profile.probeSegments, expected - 8 + 1)
        assert.equal(profile.probeStop, {
          stale: 'hard-limit', fresh: 'stale-unconfirmed', 'explicit limits': 'explicit-budget', 'partial prefix': 'prefix-limit',
        }[scenario])
        assert.equal(profile.baseLimitHit, true)
        assert.equal(profile.extraBatches, expected - 8)
        assert.equal(profile.hardLimitHit, expected === 10)
        assert.equal(profile.emptySubmissions, expected)
        assert.equal(profile.pendingSegments, 1)
        assert.equal(profile.pendingMessages, 1)
        assert.equal(profile.pendingLowerBound, true)
        assert(profile.processingLagMs! >= 48 * 3600_000)
        assert.equal(profile.oldestPendingAgeMs! >= 24 * 3600_000, scenario !== 'fresh')
        assert.doesNotMatch(JSON.stringify(profile), /private|web:|sensitive/)
        profile.pendingMessages = 123
        assert.equal(diary.profile()?.pendingMessages, 1)
        const snapshot = new Watermarks(root, 'test', 'reflection-diary-v1').inspect()
        assert.deepEqual(snapshot.batches.map(batch => batch.source), ids.slice(0, expected))
        assert.equal(snapshot.cursors[ids[expected]!], undefined)
      } finally { if (store instanceof SqliteSessionStore) store.close(); await rm(root, { recursive: true, force: true }) }
    })
  }

  test(`${Store.name}: lookahead cannot widen a retry or advance the cursor on cancellation`, async () => {
    const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
    const store = new Store(root)
    try {
      await store.init()
      await store.saveState(session.sessionId, session)
      const rows = Array.from({ length: 13 }, (_, i) => ({ role: 'user', direct_input: mark(String(i), `item-${i}`) }))
      await store.createSessionLog(physical, [...rows.slice(0, 12), rows[0]!, rows[12]!])
      const controller = new AbortController()
      const ctx = { sessionId: 'cron:fixture', projectId: 'test', signal } as ExecutionContext
      let calls = 0
      const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async (_, __, task, accepted) => {
        assert.equal(task!.includes('item-12'), ++calls === 3)
        accepted?.(ctx.sessionId)
        await diary.execute({ action: 'submit', notes: [] }, ctx)
        if (calls === 1) controller.abort()
        return ctx.sessionId
      } })
      await assert.rejects(diary.run(job, controller.signal), { name: 'AbortError' })
      assert.equal(diary.profile()?.outcome, 'cancelled')
      assert.equal(diary.profile()?.pendingMessages, 13)
      assert.equal(diary.profile()?.emptySubmissions, 0)
      await diary.run(job, signal)
      assert.equal(diary.profile()?.recovery, 'retry')
      assert.equal(diary.profile()?.pendingLowerBound, true)
      assert.equal(new Watermarks(root, 'test', 'reflection-diary-v1').inspect().cursors[physical], '12')
      await diary.run(job, signal)
      assert.equal(calls, 3)
      assert.equal(diary.profile()?.pendingMessages, 0)
      assert.equal(diary.profile()?.pendingLowerBound, false)
      assert.equal(diary.profile()?.oldestPendingAgeMs, null)
    } finally { if (store instanceof SqliteSessionStore) store.close(); await rm(root, { recursive: true, force: true }) }
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const reason of ['cursor-limit', 'segment-limit', 'end'] as const) {
    test(`${Store.name}: zero pending sample distinguishes ${reason}`, async () => {
      const root = await mkdtemp(join(process.cwd(), '.test-reflection-'))
      const store = new Store(root)
      try {
        await store.init()
        const chat = { ...session, segmentIndex: reason === 'segment-limit' ? 11 : 8 }
        await store.saveState(chat.sessionId, chat)
        for (let i = 0; i < 8; i++) {
          await store.createSessionLog(physicalSessionId(chat, i), [{ role: 'user', direct_input: mark(String(i), 'fixture') }])
        }
        const id = physicalSessionId(chat)
        if (reason === 'cursor-limit') {
          await store.createSessionLog(id, [...Array(257).fill({ role: 'assistant' }), { role: 'user', direct_input: mark('tail', 'unseen') }])
          const marks = new Watermarks(root, 'test', 'reflection-diary-v1')
          const batch = marks.prepare(id, null, '257')
          marks.claim(batch.id, 'fixture')
          marks.ack(batch.id, 'fixture')
        }
        const read = store.readSessionLog.bind(store)
        store.readSessionLog = (source, options) => {
          if (reason !== 'end') assert.notEqual(source, id, 'probe must not open the blocked source')
          return read(source, options)
        }
        const ctx = { sessionId: 'cron:fixture', projectId: 'test', signal } as ExecutionContext
        const diary: ReflectionDiary = new ReflectionDiary(root, 'test', store, { dispatch: async (_, __, ___, accepted) => {
          accepted?.(ctx.sessionId)
          await diary.execute({ action: 'submit', notes: [] }, ctx)
          return ctx.sessionId
        } })
        await diary.run(job, signal)
        const profile = diary.profile()!
        assert.equal(profile.pendingMessages, 0)
        assert.equal(profile.pendingLowerBound, reason !== 'end')
        assert.equal(profile.probeStop, reason)
        assert.equal(profile.probeSegments, reason === 'segment-limit' ? 3 : reason === 'end' ? 1 : 0)
      } finally { if (store instanceof SqliteSessionStore) store.close(); await rm(root, { recursive: true, force: true }) }
    })
  }
}
