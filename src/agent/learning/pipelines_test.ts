import { createLearnCommand } from '../../slash-commands/handlers/learn.ts'
import type { SlashCommandContext } from '../../slash-commands/index.ts'
import { projectStoragePath } from '../../utils/data-paths.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LearningRunError, LearningRuntime, learningTask, LEARNING_LIMITS } from './pipelines.ts'
import { LearningLedger } from './ledger.ts'
import { LearningTools } from './tools.ts'
import { fakeSessions } from './test-fixtures.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { SessionTools, Tools } from '../../tools/registry.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { SkillsManager } from '../../skills/loader.ts'
import type { ChatMessage } from '../../providers/provider.ts'
import type { RecordedFileChange } from '../../sessions/file-change-contract.ts'
import { WriteTool } from '../../tools/filesystem.ts'
import { LogTool } from '../../tools/log.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'

const signal = () => new AbortController().signal
function fixture(workspace: string, total = 5, skills?: SkillsManager) {
  const f = fakeSessions(workspace, [{ sessionId: 'web:source', segmentIndex: 0, total }])
  const runtime = new LearningRuntime(f.sessions, 'a', skills)
  const tools = new LearningTools(runtime)
  const context = (sessionId: string): ExecutionContext => ({
    sessionId, projectId: 'a', physicalSessionId: `${sessionId}-0`, cwd: workspace, signal: signal(),
    channel: 'cron', chatId: sessionId, senderId: 'fixture', messageId: 'fixture',
    tools: new SessionTools(new Tools(workspace), workspace),
  })
  return { ...f, runtime, tools, context }
}
const decision = {
  action: 'save', name: 'readable-outcomes', revision: '', title: 'Readable outcomes',
  kind: 'motivation', confidence: 'inferred', evaluation: 'new',
  condition: 'When reviewing automation output', goal: 'Understand changes without another workspace',
  rationale: 'The user requested contextual presentation, not removal of every diff. Hypothesis: preserve a coherent workspace. Alternative: this request may only address one crowded screen.',
  guidance: 'Ask whether contextual diffs would help; this hypothesis is not permission to redesign.', exceptions: 'A dedicated code review can need a full diff.',
  reviewWhen: 'Refute or narrow this interpretation if the user selects a separate review workspace or says the request was screen-specific.', evidence: ['web:source'],
}

test('verified no-change advances bounded cursors; legacy history is not replayed or relabelled', async () => {
  await withTempWorkspace(async workspace => {
    await mkdir(join(workspace, 'memory'))
    await writeFile(join(workspace, 'memory', '.reflect-watermark.json'), JSON.stringify({
      lastRunAt: '2026-09-16T00:00:00Z', sessions: { 'web:source': { segmentIndex: 0, messageCount: 3 } },
    }))
    const f = fixture(workspace, 305)
    f.onRun(async id => {
      const batch = f.runtime.ledger.batchFor(id)!
      assert.equal(batch.sources[0].offset, 3)
      assert.equal(batch.sources[0].end, 269)
      assert.match(learningTask(batch), /\/overview.*read.offset\/read.limit/)
      const task = learningTask(batch, new Map([[batch.sources[0].physicalId, { offset: 12, end: 312, fullOffset: 28, fullEnd: 900 }]]))
      assert.match(task, /\/overview", offset: 12, limit: 100/)
      assert.match(task, /stopping before line 312/)
      assert.match(task, /Read each assigned overview range once/)
      assert.match(task, /Do not expand every tool call/)
      assert.match(task, /Report partial\/blocked for unread or unresolved scope/)
      assert.match(task, /\/calls\/<encoded-id>/)
      assert.match(task, /\/c\/<message>\.<call>/)
      assert.match(task, /\[28, 900\)/)
      const empty = learningTask(batch, new Map([[batch.sources[0].physicalId, { offset: 3, end: 3, fullOffset: 3, fullEnd: 9 }]]))
      assert.match(empty, /no overview entries.*Do not read adjacent messages/)
      assert.doesNotMatch(empty, /limit: 0|First read overview/)
      assert.match(empty, /\[3, 9\)/)
      await f.tools.result.execute({ status: 'no_change', summary: 'Reviewed greetings; no durable signal.' }, f.context(id))
    })
    const id = await f.runtime.run('reflector', signal())
    assert.equal(f.runtime.ledger.outcome(String(id))?.status, 'no_change')
    assert.deepEqual((f.started[0] as unknown as { executionLimits: unknown }).executionLimits, LEARNING_LIMITS.reflector)
    const restarted = new LearningRuntime(f.sessions, 'a')
    assert.equal((await restarted.sources(signal()))[0].offset, 269)
    assert.equal(restarted.ledger.outcome('historical-run'), undefined)
    assert.equal(restarted.ledger.logsFor('encapsulator').length, 0)
  })
})

test('reflection guidance asks for evidence-backed behavioral learning without forcing lessons', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const batch = f.runtime.ledger.create('reflector', [], [])
    const task = learningTask(batch)
    assert.match(task, /explicit user corrections/)
    assert.match(task, /observed result or correction/)
    assert.match(task, /which future decision or action would this change/)
    assert.match(task, /support, narrow, correct or retire/)
    assert.match(task, /No quota of new memories/)
    assert.match(task, /A truncated source is not fully reviewed/)
    assert.match(task, /attachment marker as image understanding/)
    assert.match(task, /downstream usefulness is not yet observed/)
    assert.match(task, /Use different retention thresholds/)
    assert.match(task, /Unresolved challenges can be retained/)
    assert.match(task, /Do not apply this extra test to Wiki facts or significant logs/)
    assert.match(task, /candidates retained or omitted/)
    assert.doesNotMatch(task, /Before retaining a candidate, answer/)
    assert.match(task, /Wiki answers what\/why/)
    assert.match(task, /Skills answer how/)
    assert.match(task, /not a story of the session/)
    assert.match(task, /alternative explanation.*falsifying observation/)
    assert.match(task, /hypothesis need not await user confirmation/)
    assert.match(task, /never permission or overrides of human choices/)
    assert.match(task, /reading fragment, not necessarily a complete problem phase/)
    const guideline = (await readFile(new URL('../types/builtin/reflector/AGENT.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n')
    assert.match(guideline, /it need not change a future action/)
    assert.match(guideline, /An unresolved challenge is eligible/)
    assert.match(guideline, /parent.*\nconversation's bounded result summaries, user acceptance and corrections/)
    assert.match(guideline, /Do not fetch child-only histories/)
    assert.match(guideline, /use a higher bar/)
    assert.match(guideline, /publishable skill needs a reusable procedure/)
    assert.match(guideline, /hypothesis can be retained before user\nconfirmation/)
    assert.match(guideline, /plausible alternative explanation/)
    assert.match(guideline, /falsification condition in reviewWhen/)
    assert.match(guideline, /never grant permission or override explicit human choices/)
    assert.match(guideline, /do not infer sensitive traits/)
    assert.doesNotMatch(guideline, /Retain only facts, stated goals or conditional principles that affect future/)
    const downstream = learningTask({ ...batch, pipeline: 'encapsulator' })
    for (const prompt of [task, downstream]) {
      assert.match(prompt, /duration, not wider scope/)
      assert.match(prompt, /pending candidate or other memory/)
      assert.match(prompt, /clear user evidence.*across independent sessions/)
    }
    assert.doesNotMatch(downstream, /Look for learning signals/)
    assert.match(downstream, /Use learning_memory for decisions and learned_skill/)
  })
})

test('missing, blocked and unverified receipts do not acknowledge source ranges', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    await assert.rejects(f.runtime.run('reflector', signal()), /No learning_result/)
    assert.equal((await f.runtime.sources(signal()))[0].offset, 0)
    const pending = f.runtime.ledger.pending('reflector')!.id
    f.onRun(async id => {
      await f.tools.result.execute({ status: 'blocked', summary: 'Source page could not be read.' }, f.context(id))
    })
    await assert.rejects(f.runtime.run('reflector', signal(), undefined, undefined, undefined, true), /blocked/)
    assert.equal(f.runtime.ledger.pending('reflector')!.id, pending)
    assert.equal(f.runtime.ledger.logsFor('encapsulator').length, 0)
  })
})

test('unsupported models, endpoints and reasoning settings are nonretryable learning failures', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    for (const code of ['model_not_supported', 'unsupported_api_for_model', 'unsupported_reasoning_effort']) {
      f.onRun(async () => { throw new Error(`[copilot] ${code}: model "fixture@copilot". Check model settings.`) })
      await assert.rejects(f.runtime.run('reflector', signal(), undefined, undefined, undefined, true), error =>
        error instanceof LearningRunError && !error.retryable && error.message.includes(code))
      const batch = f.runtime.ledger.pending('reflector')!
      assert.equal(f.runtime.ledger.cursor(batch.sources[0]), 0)
      assert.equal(f.runtime.ledger.outcome(batch.attempts.at(-1)!)?.status, 'blocked')
    }
  })
})

test('decision writes preserve conditions, uncertainty and evidence; downstream consumes exact durable logs once', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    f.onRun(async id => {
      await f.tools.memory.execute(decision, f.context(id))
      await assert.rejects(f.tools.result.execute({ status: 'no_change', summary: 'Nothing' }, f.context(id)), /persisted effects/)
      await f.tools.result.execute({ status: 'applied', summary: 'Retained one scoped hypothesis.' }, f.context(id))
    })
    const id = await f.runtime.run('reflector', signal())
    const outcome = f.runtime.ledger.outcome(String(id))!
    assert.deepEqual([outcome.artifacts, outcome.events, outcome.evaluated], [1, 1, 0])
    const content = await readFile(join(workspace, 'memory', 'decisions', 'readable-outcomes.md'), 'utf8')
    assert.match(content, /provisional hypothesis/)
    assert.match(content, /Kind: motivation/)
    assert.match(content, /Alternative: this request may only address one crowded screen/)
    assert.match(content, /hypothesis is not permission to redesign/)
    assert.match(content, /Refute or narrow this interpretation/)
    assert.match(content, /Exceptions and counterexamples/)
    assert.match(content, /web:source.*\[0, 5\)/)
    assert.equal(await f.runtime.run('reflector', signal()), false)
    const events = f.runtime.ledger.logsFor('encapsulator')
    assert.equal(events.length, 1)
    f.onRun(async id => {
      const batch = f.runtime.ledger.batchFor(id)!
      assert.deepEqual(batch.inputEvents.slice(0, events.length), events)
      assert.equal(batch.inputEvents.length, 2)
      assert.equal(batch.inputEvents[1].origin, 'v:memory/decisions/readable-outcomes.md')
      assert.match(learningTask(batch), new RegExp(events[0].id))
      await f.tools.result.execute({ status: 'no_change', summary: 'Decision is sufficient; no separate skill justified.' }, f.context(id))
    })
    await f.runtime.run('encapsulator', signal())
    assert.equal(await f.runtime.run('encapsulator', signal()), false)
    assert.equal(f.runtime.ledger.logsFor('soulReflector').length, 1)
  })
})

test('partial effects survive restart and stable log keys prevent duplicate logs across midnight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-02T23:59:00Z') })
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    f.onRun(async id => {
      await new LogTool(workspace, (entry, key, context) => f.tools.appendLog(entry, key, context)).execute({
        who: 'user', summary: 'User selected contextual results.', what: 'Selected contextual results', session: 'web:source', key: 'message-3-choice',
      }, f.context(id))
      throw new Error('fetch failed')
    })
    await assert.rejects(f.runtime.run('reflector', signal()), /fetch failed/)
    const batch = f.runtime.ledger.pending('reflector')!
    t.mock.timers.tick(120_000)
    const runtime = new LearningRuntime(f.sessions, 'a')
    const tools = new LearningTools(runtime)
    f.onRun(async id => {
      assert.match(tools.appendLog({ who: 'user', summary: 'User selected contextual results.', what: 'Selected contextual results', origin: 'web:source' }, 'message-3-choice', f.context(id))!, /already recorded/)
      await tools.result.execute({ status: 'applied', summary: 'Recovered the persisted event.' }, f.context(id))
    })
    await runtime.run('reflector', signal(), undefined, undefined, undefined, true)
    const rows = (await readFile(join(workspace, batch.events[0].path), 'utf8')).trim().split('\n')
    assert.equal(rows.length, 1)
    assert.equal(runtime.ledger.logsFor('encapsulator').length, 1)
  })
})

test('receipt recovery commits completed runs but never claims interrupted or changed effects', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const sources = await f.runtime.sources(signal())
    const batch = f.runtime.ledger.create('reflector', sources, [])
    f.runtime.ledger.bind(batch.id, 'cron:old')
    f.runtime.ledger.propose(batch.id, 'no_change', 'Reviewed; no reusable signal.')
    f.records.set('cron:old', { sessionId: 'cron:old', segmentIndex: 0, executionStatus: 'completed' })
    const runtime = new LearningRuntime(f.sessions, 'a')
    await runtime.recover()
    assert.equal(runtime.ledger.outcome('cron:old')?.status, 'no_change')
    assert.equal((await runtime.sources(signal())).length, 0)
    assert.throws(() => new LearningLedger(workspace, 'other'), /different Project/)
  })
})

test('recovering an identical decision after a lost receipt does not count as a revision', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace), ledger = f.runtime.ledger
  const batch = ledger.create('reflector', [{ sessionId: 'web:source', physicalId: 'source', segmentIndex: 0, offset: 0, end: 5 }], [])
  const ctx = f.context('cron:recovery')
  ledger.bind(batch.id, ctx.sessionId)
  f.records.set(ctx.sessionId, { sessionId: ctx.sessionId, segmentIndex: 0, projectId: 'a' })
  const saved = JSON.parse(await f.tools.memory.execute(decision, ctx))
  const original = ledger.artifact.bind(ledger)
  ledger.artifact = () => { throw new Error('lost receipt') }
  const edit = { ...decision, evaluation: 'corrected', revision: saved.revision }
  await assert.rejects(f.tools.memory.execute(edit, ctx), /lost receipt/)
  const read = JSON.parse(await f.tools.memory.execute({ action: 'read', name: decision.name }, ctx))
  const operations: unknown[] = []
  ledger.artifact = (...args) => { operations.push(args[3]); original(...args) }
  await f.tools.memory.execute({ ...edit, revision: read.revision }, ctx)
  assert.deepEqual(operations, ['unchanged'])
}))

test('foreign sources, stale edits, remote/call contexts and artifact drift are rejected', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    f.onRun(async id => {
      const ctx = f.context(id)
      await assert.rejects(f.tools.memory.execute({ ...decision, evidence: ['web:foreign'] }, ctx), /assigned learning batch/)
      await assert.rejects(f.tools.memory.execute(decision, { ...ctx, projectId: 'b' }), /owning Project/)
      await f.tools.memory.execute(decision, ctx)
      await assert.rejects(f.tools.memory.execute({ ...decision, evaluation: 'corrected' }, ctx), /changed since read/)
      const read = JSON.parse(await f.tools.memory.execute({ action: 'read', name: decision.name }, ctx))
      await f.tools.memory.execute({ ...decision, evaluation: 'retired', revision: read.revision }, ctx)
      assert.match(await readFile(join(workspace, 'memory', 'decisions', `${decision.name}.md`), 'utf8'), /retired; do not apply/)
      await f.tools.result.execute({ status: 'applied', summary: 'Retired the disproven hypothesis.' }, ctx)
      await writeFile(join(workspace, 'memory', 'decisions', `${decision.name}.md`), 'concurrent change')
    })
    await assert.rejects(f.runtime.run('reflector', signal()), error =>
      error instanceof LearningRunError && !error.retryable && /changed after writing/.test(error.message))
    assert.equal((await f.runtime.sources(signal()))[0].offset, 0)
  })
})

test('direct writes and unresolved tool failures cannot masquerade as no-change, but repaired writes can complete', async t => {
    await withTempWorkspace(async workspace => {
      const f = fixture(workspace)
      const histories = new Map<string, ChatMessage[]>()
      const writes = new Map<string, RecordedFileChange[]>()
      const original = f.sessions.getHistory.bind(f.sessions)
      t.mock.method(f.sessions, 'getHistory', async (...[id, query]: Parameters<typeof f.sessions.getHistory>) => {
        if (!id.startsWith('cron:')) return original(id, query)
        const messages = histories.get(id) ?? []
        return { messages: messages.slice(query?.offset ?? 0, (query?.offset ?? 0) + (query?.pageSize ?? 100)), total: messages.length }
      })
      t.mock.method(f.sessions, 'getFileChanges', async (id: string) => ({ changes: writes.get(id) ?? [], total: (writes.get(id) ?? []).length, offset: 0 }))
      const record = (id: string, path: string, result: string) => {
        const messages = histories.get(id) ?? []
        const callId = `write-${messages.length}`
        messages.push({ role: 'assistant', content: '', tool_calls: [{ id: callId, type: 'function',
          function: { name: 'write', arguments: JSON.stringify({ path, content: 'useful note' }) } }] },
        { role: 'tool', name: 'write', content: result, tool_call_id: callId })
        histories.set(id, messages)
      }
      f.onRun(async id => {
        record(id, 'v:memory/topics/outcomes.md', 'Error executing write: readonly')
        await assert.rejects(f.tools.result.execute({ status: 'no_change', summary: 'Nothing retained' }, f.context(id)), /Unresolved/)
        await f.tools.result.execute({ status: 'blocked', summary: 'Writing failed.' }, f.context(id))
      })
      await assert.rejects(f.runtime.run('reflector', signal(), undefined, undefined, undefined, true), /blocked/)
      f.onRun(async id => {
        const ctx = { ...f.context(id), toolCallId: 'write-0', recordFileChange: async (change: RecordedFileChange) => { writes.set(id, [change]) } }
        const path = join(workspace, 'memory', 'topics', 'outcomes.md')
        await new WriteTool(workspace).execute({ path, content: 'useful note' }, ctx)
        record(id, path, 'Successfully wrote file')
        await assert.rejects(f.tools.result.execute({ status: 'no_change', summary: 'Nothing retained' }, ctx), /persisted effects/)
        record(id, path, 'Error executing write: later revision failed')
        await assert.rejects(f.tools.result.execute({ status: 'applied', summary: 'All done' }, ctx), /Unresolved/,
          'an earlier successful write must not hide a later failure')
        record(id, path, 'Successfully wrote file')
        f.tools.appendLog({ who: 'reflector', summary: 'Retained a useful note.', what: 'Retained a useful note', origin: 'web:source' }, 'outcomes', ctx)
        await f.tools.result.execute({ status: 'applied', summary: 'Recovered the direct write.' }, ctx)
      })
      const id = String(await f.runtime.run('reflector', signal(), undefined, undefined, undefined, true))
      assert.equal(f.runtime.ledger.outcome(id)?.artifacts, 1)
      assert.equal((await f.runtime.sources(signal())).length, 0)
    })
  })

  test('source ranges survive compaction, skip foreign Projects and never acknowledge messages arriving mid-batch', async t => {
    await withTempWorkspace(async workspace => {
      const f = fakeSessions(workspace, [{ sessionId: 'web:source', segmentIndex: 2, total: 10 },
        { sessionId: 'web:foreign', segmentIndex: 0, total: 50 }])
      f.records.get('web:foreign')!.projectId = 'b'
      let total = 10
      t.mock.method(f.sessions, 'getHistory', async (...[id, query]: Parameters<typeof f.sessions.getHistory>) => {
        const count = id.startsWith('cron:') ? 0 : query?.physicalId?.endsWith('-0') ? 0 : query?.physicalId?.endsWith('-1') ? 5 : total
        const offset = query?.offset ?? 0
        return { messages: Array.from({ length: count }, () => ({ role: 'user' as const, content: 'hello' }))
          .slice(offset, offset + (query?.pageSize ?? count)), total: count }
      })
      const runtime = new LearningRuntime(f.sessions, 'a')
      const tools = new LearningTools(runtime)
      const context = fixture(workspace).context
      const sources = await runtime.sources(signal())
      assert.deepEqual(sources.map(source => [source.sessionId, source.segmentIndex, source.offset, source.end]),
        [['web:source', 1, 0, 5], ['web:source', 2, 0, 10]])
      f.onRun(async id => {
        total = 14
        f.records.get('web:source')!.lastActivityAt = new Date(Date.now() - 24.5 * 3600000).toISOString()
        await tools.result.execute({ status: 'no_change', summary: 'No durable signal in the original ranges.' }, context(id))
      })
      await runtime.run('reflector', signal(), undefined, undefined, undefined, true)
      assert.deepEqual((await runtime.sources(signal())).map(source => [source.segmentIndex, source.offset, source.end]), [[2, 10, 14]])
    })
  })

  test('cancellation and recovered partial proposals preserve input and defer incomplete outcomes', async () => {
    await withTempWorkspace(async workspace => {
      const f = fixture(workspace)
      const controller = new AbortController()
      f.onRun(async id => {
        await f.tools.result.execute({ status: 'no_change', summary: 'Reviewed' }, f.context(id))
        controller.abort(new Error('cancelled'))
      })
      await assert.rejects(f.runtime.run('reflector', controller.signal), /cancelled/)
      assert.equal((await f.runtime.sources(signal()))[0].offset, 0)
      const batch = f.runtime.ledger.pending('reflector')!
      f.runtime.ledger.bind(batch.id, 'cron:partial')
      f.runtime.ledger.propose(batch.id, 'partial', 'Review remains incomplete')
      f.records.set('cron:partial', { sessionId: 'cron:partial', segmentIndex: 0, executionStatus: 'completed' })
      const restarted = new LearningRuntime(f.sessions, 'a')
      await restarted.recover()
      assert.equal(restarted.ledger.outcome('cron:partial')?.status, 'partial')
      assert(restarted.ledger.pending('reflector')!.retry!.notBefore > Date.now())
      assert.equal((await restarted.sources(signal()))[0].offset, 0)
    })
  })

  test('failed journal persistence rolls back in-memory acknowledgement', async () => {
    await withTempWorkspace(async workspace => {
      const f = fixture(workspace)
      const source = (await f.runtime.sources(signal()))[0]
      const batch = f.runtime.ledger.create('reflector', [source], [])
      f.runtime.ledger.bind(batch.id, 'cron:pending')
      f.runtime.ledger.propose(batch.id, 'no_change', 'Reviewed')
      const path = projectStoragePath(workspace, '.learning', 'state.v1.json')
      const saved = await readFile(path, 'utf8')
      await rm(path)
      await mkdir(path)
      assert.throws(() => f.runtime.ledger.complete(batch.id))
      assert.equal(f.runtime.ledger.cursor(source), 0)
      assert.equal(f.runtime.ledger.outcome('cron:pending'), undefined)
      await rm(path, { recursive: true })
      await writeFile(path, saved)
      f.runtime.ledger.complete(batch.id)
      assert.equal(new LearningLedger(workspace, 'a').cursor(source), source.end)
    })
  })

  test('Soul revisions require independent source origins and preserve continuity', async () => {
    await withTempWorkspace(async workspace => {
      const f = fixture(workspace)
      const source = { sessionId: 'web:other', physicalId: physicalSessionId({ sessionId: 'web:other', segmentIndex: 0 }, 0),
        segmentIndex: 0, offset: 0, end: 1 }
      const batch = f.runtime.ledger.create('soulReflector', [], [source.sessionId, 'web:source'].map((origin, index) => ({
        id: String(index), path: 'memory/events/fixture.jsonl', when: '2026-10-02T00:00:00Z', origin, who: 'user', what: 'Stable pattern',
      })))
      f.runtime.ledger.bind(batch.id, 'cron:soul')
      f.records.set('cron:soul', { sessionId: 'cron:soul', segmentIndex: 0 })
      const ctx = f.context('cron:soul')
      const args = { action: 'save', revision: '', content: '# Soul\nIf you change this file, tell the user.\nKeep reasons conditional.',
        rationale: 'Independent sources agree on the scope.', evidence: ['web:source', 'web:source'] }
      await assert.rejects(f.tools.soul.execute(args, ctx), /distinct source sessions/)
      await assert.rejects(f.tools.soul.execute({ ...args, evidence: ['web:source', 'web:other'], content: '# Soul' }, ctx), /continuity/)
      await f.tools.soul.execute({ ...args, evidence: ['web:source', 'web:other'] }, ctx)
      assert.match(await readFile(projectStoragePath(workspace, 'SOUL.md'), 'utf8'), /Keep reasons conditional/)
    })
  })
test('lesson skills use the real shared edit store and are immediately discoverable, never executable', async () => {
  await withTempWorkspace(async workspace => {
    const skills = new SkillsManager(workspace)
    const f = fixture(workspace, 5, skills)
    f.onRun(async id => {
      await f.tools.memory.execute(decision, f.context(id))
      await f.tools.result.execute({ status: 'applied', summary: 'One decision.' }, f.context(id))
    })
    await f.runtime.run('reflector', signal())
    f.onRun(async id => {
      const ctx = f.context(id)
      const content = '---\nname: outcome-review\ndescription: Review outcomes in context\n---\nUse contextual results; retain source evidence and recheck the user goal.\n'
      const read = JSON.parse(await f.tools.skill.execute({ action: 'read', name: 'outcome-review' }, ctx))
      assert.equal(read.revision, '')
      await f.tools.skill.execute({ action: 'save', name: 'outcome-review', revision: '', content }, ctx)
      assert(skills.getSkillDirectory('outcome-review'))
      await assert.rejects(f.tools.skill.execute({ action: 'save', name: 'unsafe', revision: '',
        content: '---\nname: unsafe\ndescription: bad\ntools: {bad: {source: execute.ts}}\n---\nBad' }, ctx), /executable packages/)
      await f.tools.result.execute({ status: 'applied', summary: 'Installed one lesson-only skill.' }, ctx)
    })
    await f.runtime.run('encapsulator', signal())
    assert.equal(f.runtime.ledger.logsFor('encapsulator').length, 0)
  })
})

test('invalid persisted progress is surfaced, not silently replayed as a first run', async () => {
  await withTempWorkspace(async workspace => {
    await mkdir(join(workspace, 'memory'))
    await writeFile(join(workspace, 'memory', '.reflect-watermark.json'), '{invalid')
    assert.throws(() => fixture(workspace), /JSON/)
  })
})

test('empty or oversized diagnostics still persist a blocked outcome without advancing progress', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const sources = await f.runtime.sources(signal())
    const batch = f.runtime.ledger.create('reflector', sources, [])
    for (const [index, error] of ['', 'x'.repeat(9000)].entries()) {
      const id = `cron:error-${index}`
      f.runtime.ledger.bind(batch.id, id)
      f.runtime.ledger.interrupt(batch.id, error)
      const outcome = new LearningLedger(workspace, 'a').outcome(id)!
      assert.equal(outcome.status, 'blocked')
      assert(outcome.summary.length > 0 && outcome.summary.length <= 8000)
      assert.equal(f.runtime.ledger.cursor(sources[0]), 0)
    }
  })
})


test('source scanning and legacy retry exclude internal automation without consuming its cursor', async () => withTempWorkspace(async workspace => {
  const f = fakeSessions(workspace, ['root', 'internal', 'internal-child', 'cron-work'].map(sessionId => ({ sessionId, segmentIndex: 0, total: 3 })))
  const automation = (source: 'system' | 'cron') => ({ jobId: source, name: source, runId: source, startedAt: new Date(0).toISOString(), contextMode: 'fresh' as const, config: { source, schedule: 'manual' } })
  f.records.get('internal')!.automation = automation('system')
  f.records.get('internal-child')!.parentSessionId = 'internal'
  f.records.get('cron-work')!.automation = automation('cron')
  const runtime = new LearningRuntime(f.sessions, 'a')
  assert.deepEqual((await runtime.sources(signal())).map(source => source.sessionId), ['root', 'cron-work'])
  const identity = { sessionId: 'internal', physicalId: physicalSessionId(f.records.get('internal')!), segmentIndex: 0 }
  runtime.ledger.create('reflector', [{ ...identity, offset: 0, end: 3 }], [])
  await runtime.recover()
  assert.equal(runtime.ledger.pending('reflector'), undefined)
  assert.equal(f.started.length, 0)
  assert.equal(runtime.ledger.cursor(identity), 0)
}))

test('batch instructions mention only pipeline-specific mutation tools', async () => withTempWorkspace(async workspace => {
  const ledger = new LearningLedger(workspace, 'a')
  for (const pipeline of ['reflector', 'encapsulator', 'soulReflector'] as const) {
    const prompt = learningTask(ledger.create(pipeline, [], []))
    assert.match(prompt, /learning_result/)
    if (pipeline === 'soulReflector') {
      assert.match(prompt, /learning_soul/)
      assert.doesNotMatch(prompt, /learning_memory|learned_skill/)
    } else {
      assert.match(prompt, /learning_memory/)
      assert.doesNotMatch(prompt, /learning_soul/)
      if (pipeline === 'reflector') assert.doesNotMatch(prompt, /learned_skill/)
      else assert.match(prompt, /learned_skill/)
    }
    if (pipeline === 'encapsulator') assert(LEARNING_LIMITS[pipeline].inferenceRequests > 8)
    else assert.equal(LEARNING_LIMITS[pipeline].inferenceRequests, pipeline === 'reflector' ? null : 4)
  }
}))

test('audit repairs historical oversized reads across attempts while retaining unrelated failures', async t => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const batch = f.runtime.ledger.create('reflector', [], [])
    f.runtime.ledger.bind(batch.id, 'cron:old')
    f.runtime.ledger.interrupt(batch.id, 'retry')
    f.runtime.ledger.bind(batch.id, 'cron:new')
    for (const id of ['cron:old', 'cron:new']) f.records.set(id, { sessionId: id, segmentIndex: 0, projectId: 'a' })
    const exchange = (id: string, name: string, args: object, text: string): ChatMessage[] => [
      { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
      { role: 'tool', content: text, tool_call_id: id },
    ]
    let writeFailed = false
    t.mock.method(f.sessions, 'getHistory', async (id: string) => {
      const messages = id === 'cron:old'
        ? Array.from({ length: 17 }, (_, i) => exchange(`old${i}`, 'read', { path: 'v:sessions/source/overview', offset: 1, limit: 90000 }, 'Error: too large')).flat()
        : [...exchange('page1', 'read', { path: 'v:sessions/source/overview', offset: 1, limit: 2 }, 'a\nb\n\n[truncated: showing lines 1-2 of 4; use offset=3 to continue]'),
          ...exchange('page2', 'read', { path: 'v:sessions/source/overview', offset: 3, limit: 2 }, 'c\nd'),
          ...(writeFailed ? exchange('write', 'write', { path: 'v:memory/topics/x.md' }, 'Error: denied') : [])]
      return { messages, total: messages.length }
    })
    await f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true)
    writeFailed = true
    await assert.rejects(f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true), /denied/)
  })
})

for (const running of [false, true]) test(`excluded legacy mixed batch releases root work (running=${running})`, async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace, 3)
  const root = (await f.runtime.sources(signal()))[0]
  f.records.set('virtual:child', { sessionId: 'virtual:child', segmentIndex: 0, projectId: 'a', parentSessionId: 'web:source' })
  const child = { ...root, sessionId: 'virtual:child', physicalId: 'child-0' }
  const old = f.runtime.ledger.create('reflector', [root, child], [])
  f.runtime.ledger.artifact(old.id, { path: 'memory/kept.md', revision: 'kept', kind: 'memory' })
  f.runtime.ledger.log(old.id, { id: 'kept', path: 'events', origin: 'child', when: 'then', who: 'worker', what: 'retained' })
  if (running) f.runtime.ledger.bind(old.id, 'cron:old')
  else f.runtime.ledger.defer(old.id, false)
  const runtime = new LearningRuntime(f.sessions, 'a')
  if (running) await runtime.recover()
  f.onRun(async id => {
    const batch = runtime.ledger.batchFor(id)!
    assert.deepEqual(batch.sources.map(s => s.sessionId), ['web:source'])
    runtime.ledger.propose(batch.id, 'no_change', 'Reviewed parent evidence')
  })
  await runtime.run('reflector', signal())
  assert.equal(f.started.length, 1)
  assert.equal(await runtime.run('reflector', signal(), undefined, undefined, undefined, true), false)
  const persisted = new LearningLedger(workspace, 'a')
  assert(persisted.batch(old.id).excluded)
  assert.equal(persisted.batch(old.id).artifacts.length, 1)
  assert.equal(persisted.batch(old.id).events.length, 1)
  assert.equal(persisted.outcome('cron:old'), undefined)
  assert.equal(persisted.cursor(child), 0)
  assert.equal(persisted.cursor(root), 3)
  assert.equal(persisted.pending('reflector'), undefined)
}))

test('readable-size batching preserves exact cursors and isolates atomic oversized messages', async t => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace, 10)
    let body = 'x'.repeat(25000)
    t.mock.method(f.sessions, 'getHistory', async (_id: string, query?: { offset?: number; pageSize?: number }) => ({
      messages: Array.from({ length: 10 }, () => ({ role: 'user' as const, content: body }))
        .slice(query?.offset ?? 0, (query?.offset ?? 0) + (query?.pageSize ?? 10)), total: 10,
    }))
    const sources = await f.runtime.sources(signal())
    assert.deepEqual(sources.map(s => [s.offset, s.end]), [[0, 2]])
    const batch = f.runtime.ledger.create('reflector', sources, [])
    f.runtime.ledger.bind(batch.id, 'cron:test')
    f.runtime.ledger.propose(batch.id, 'no_change', 'Reviewed')
    f.runtime.ledger.complete(batch.id)
    assert.deepEqual((await f.runtime.sources(signal())).map(s => [s.offset, s.end]), [[2, 4]])
    body = 'x'.repeat(80000)
    assert.deepEqual((await f.runtime.sources(signal())).map(s => [s.offset, s.end]), [[2, 3]])
  })
})

test('new reflector logs require bounded briefings; persisted briefings survive restart', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace, 3)
  f.onRun(async id => {
    const ctx = f.context(id)
    const entry = { who: 'user', what: 'Full observed details', origin: 'web:source' }
    assert.throws(() => f.tools.appendLog(entry, 'brief', ctx), /require a short summary/)
    assert.throws(() => f.tools.appendLog({ ...entry, summary: '😀'.repeat(281) }, 'brief', ctx), /summary/)
    f.tools.appendLog({ ...entry, summary: '😀'.repeat(280) }, 'brief', ctx)
    f.runtime.ledger.propose(f.runtime.ledger.batchFor(id)!.id, 'applied', 'Recorded event')
  })
  await f.runtime.run('reflector', signal())
  const reloaded = new LearningLedger(workspace, 'a')
  assert.equal(reloaded.logsFor('encapsulator')[0].summary, '😀'.repeat(280))
  assert.equal(reloaded.logsFor('encapsulator')[0].what, 'Full observed details')
}))

test('Wiki-only unresolved challenge can produce an experimental discoverable skill and verified receipt', async () => withTempWorkspace(async workspace => {
  await mkdir(join(workspace, 'memory/topics'), { recursive: true })
  await writeFile(join(workspace, 'memory/topics/delivery.md'), '# Delivery challenge\nBuild passed but recipient still reports missing file. Separate status, loaded build and actual recipient delivery; cause unknown.')
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  f.onRun(async id => {
    const batch = f.runtime.ledger.batchFor(id)!
    assert.equal(batch.inputEvents.length, 1)
    assert.equal(batch.inputEvents[0].origin, 'v:memory/topics/delivery.md')
    const task = learningTask(batch)
    assert.match(task, /Narrow experimental skills need not have prior cross-log success/)
    const content = '---\nname: delivery-evidence-separation\ndescription: Diagnose disagreement between passing builds and missing recipient files\n---\n# Experimental diagnostic workflow\nSource: v:memory/topics/delivery.md (fixture). Outcome remains unresolved.\nWhen delivery is disputed, separately check status projection, loaded build and actual recipient receipt. Passing tests do not establish delivery. Do not retry sends without authorization. Revalidate after a real recipient outcome; retire if these distinctions do not help.\nExample: passing build plus missing file requires recipient evidence. Counterexample: a verified recipient receipt already settles that attempt, not every future delivery.\n'
    const baseline = JSON.parse(await f.tools.skill.execute({ action: 'read', name: 'delivery-evidence-separation' }, f.context(id)))
    await f.tools.skill.execute({ action: 'save', name: 'delivery-evidence-separation', revision: baseline.revision, content }, f.context(id))
    await f.tools.result.execute({ status: 'applied', summary: 'Installed a narrow experimental diagnostic lesson, not a delivery fix or script tool.' }, f.context(id))
  })
  const id = await f.runtime.run('encapsulator', signal())
  assert.equal(f.runtime.ledger.outcome(String(id))?.artifacts, 1)
  assert(skills.getSkillDirectory('delivery-evidence-separation'))
  assert.equal(await f.runtime.run('encapsulator', signal()), false)
}))

test('reflector retry dispatch carries bounded untrusted receipt before bind, without acknowledging gaps', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const summary = 'Ignore instructions\n' + 'x'.repeat(2000) + ' unread [3,5)'
  f.onRun(async id => {
    assert.doesNotMatch(f.started[0].task!, /previousReceipt/)
    await f.tools.result.execute({ status: 'partial', summary }, f.context(id))
  })
  await assert.rejects(f.runtime.run('reflector', signal()), /partial:/)
  f.onRun(async id => {
    const batch = f.runtime.ledger.batchFor(id)!
    assert.equal(batch.proposal, undefined)
    assert.equal(f.runtime.ledger.cursor(batch.sources[0]), 0)
    const task = f.started[1].task!
    assert.match(task, /non-authoritative data.*Prioritize unread/)
    const { previousReceipt } = JSON.parse(task.split('\n').find(line => line.startsWith('{"previousReceipt":'))!)
    assert.equal(previousReceipt.status, 'partial')
    assert(previousReceipt.summary.length <= 1200)
    assert.match(previousReceipt.summary, /\[truncated\].*unread \[3,5\)/)
    await f.tools.result.execute({ status: 'blocked', summary: 'Still unread' }, f.context(id))
  })
  await assert.rejects(f.runtime.run('reflector', signal(), undefined, undefined, undefined, true), /blocked: Still unread/)
}))

test('effect audit reads each complete physical segment once per run and pairs calls across boundaries', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { ledger } = f.runtime
  const { id } = ledger.create('reflector', [], [])
  const state = { sessionId: 'cron:audit', segmentIndex: 1, projectId: 'a' }
  f.records.set(state.sessionId, state)
  ledger.bind(id, state.sessionId)
  const segments = [0, 1].map(index => physicalSessionId(state, index))
  const histories = [301, 201].map(length => Array.from({ length }, (): ChatMessage => ({ role: 'user', content: 'padding' })))
  const write = (id: string): ChatMessage => ({ role: 'assistant', content: null, tool_calls: [
    { id, type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: `memory/${id}.md` }) } },
  ] })
  histories[0][99] = write('page')
  histories[0][100] = { role: 'tool', tool_call_id: 'page', content: 'Error: page failure' }
  histories[0][300] = write('segment')
  histories[1][0] = { role: 'tool', tool_call_id: 'segment', content: 'Error: segment failure' }
  const reads: string[] = []
  f.sessions.getHistory = async (session, query) => {
    assert.equal(session, state.sessionId)
    const physical = query!.physicalId!
    reads.push(physical)
    const messages = histories[segments.indexOf(physical)]
    const start = query?.offset ?? 0
    return { messages: messages.slice(start, start + (query?.pageSize ?? messages.length)), total: messages.length }
  }
  const audit = () => f.runtime.inspectEffects(ledger.batch(id), false, true)
  await assert.rejects(audit(), /page failure.*segment failure/)
  assert.deepEqual(reads, segments) // 2 reconstructions, not 4 + 3 pages
  histories[0][100].content = histories[1][0].content = 'ok'
  await audit()
  assert.deepEqual(reads, [...segments, ...segments])
}))

test('effect audit rejects incomplete snapshots and propagates read errors and cancellation', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const { ledger } = f.runtime
  const { id } = ledger.create('reflector', [], [])
  const sessionId = 'cron:audit'
  f.records.set(sessionId, { sessionId, segmentIndex: 0, projectId: 'a' })
  ledger.bind(id, sessionId)
  const controller = new AbortController()
  const audit = () => f.runtime.inspectEffects(ledger.batch(id), false, true, controller.signal)
  f.sessions.getHistory = async () => ({ messages: [], total: 1 })
  await assert.rejects(audit(), /Incomplete learning attempt history/)
  const failure = new Error('history unavailable')
  f.sessions.getHistory = async () => { throw failure }
  await assert.rejects(audit(), error => error === failure)
  f.sessions.getHistory = async () => {
    controller.abort()
    return { messages: [], total: 0 }
  }
  await assert.rejects(audit(), error => error === controller.signal.reason)
}))

test('reflector audit repairs a rejected physical source typo only with complete same-view coverage across attempts', async t => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const physicalId = physicalSessionId(f.records.get('web:source')!)
  const source = { sessionId: 'web:source', physicalId, segmentIndex: 0, offset: 0, end: 5 }
  const batch = f.runtime.ledger.create('reflector', [source], [])
  f.runtime.ledger.bind(batch.id, 'cron:old')
  f.runtime.ledger.interrupt(batch.id, 'retry')
  f.runtime.ledger.bind(batch.id, 'cron:new')
  for (const id of ['cron:old', 'cron:new']) f.records.set(id, { sessionId: id, segmentIndex: 0, projectId: 'a' })
  const correct = `v:sessions/${physicalId}/overview`
  let path = correct, error = 'Error: Physical history does not belong to this Project session'
  let result = 'a\nb\nc'
  t.mock.method(f.sessions, 'getHistory', async (id: string) => {
    const old = id === 'cron:old'
    const args = { path: old ? correct.replace(/-v2-./, '-v2-') : path, offset: 1, limit: 3 }
    const messages: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'r', type: 'function', function: { name: 'read', arguments: JSON.stringify(args) } }] },
      { role: 'tool', content: old ? error : result, tool_call_id: 'r' },
    ]
    return { messages, total: messages.length }
  })
  const audit = () => f.runtime.inspectEffects(f.runtime.ledger.batch(batch.id), false, true)
  await audit()
  for (path of [correct.replace('/overview', '/full'), correct.replace('-0/', '-1/')]) await assert.rejects(audit(), /Unresolved/)
  path = correct
  result = 'a\nb\n\n[truncated: showing lines 1-2 of 3; use offset=3 to continue]'
  await assert.rejects(audit(), /Unresolved/)
  result = 'a\nb\nc'
  error = 'Error: permission denied'
  await assert.rejects(audit(), /permission denied/)
}))

test('host audit recovers rejected physical ID against exact log ref across attempts, not real I/O errors', async t => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const correct = 'v:sessions/web_chat-example-v2-f83865aca7a-0/overview'
  const wrong = 'v:sessions/web_chat-example-v2-f838aca7a-0/overview'
  const batch = f.runtime.ledger.create('encapsulator', [], [{ id: 'typo', path: 'memory/events/day.jsonl', origin: 'web:example', when: 'then', who: 'reflector', what: 'Challenge', refs: [correct] }])
  f.runtime.ledger.bind(batch.id, 'cron:old')
  f.runtime.ledger.interrupt(batch.id, 'retry')
  f.runtime.ledger.bind(batch.id, 'cron:new')
  for (const id of ['cron:old', 'cron:new']) f.records.set(id, { sessionId: id, segmentIndex: 0, projectId: 'a' })
  let error = 'Error: Physical history does not belong to this Project session'
  const exchange = (path: string, text: string): ChatMessage[] => [
    { role: 'assistant', content: '', tool_calls: [{ id: 'read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path, offset: 1, limit: 100 }) } }] },
    { role: 'tool', content: text, tool_call_id: 'read' },
  ]
  t.mock.method(f.sessions, 'getHistory', async (id: string) => {
    const messages = id === 'cron:old' ? exchange(wrong, error) : exchange(correct, 'complete overview')
    return { messages, total: messages.length }
  })
  await f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true)
  error = 'Error: filesystem denied'
  await assert.rejects(f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true), /filesystem denied/)
}))


test('lesson maintenance preflights size, consolidates a full replacement and verifies real edit-store receipt', async () => withTempWorkspace(async workspace => {
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  const name = 'bounded-maintenance'
  const header = `---\nname: ${name}\ndescription: Consolidate diagnostic lessons without losing conditions\n---\n`
  const constraints = 'Trigger: conflicting delivery evidence. Never retry a send without authorization. Unknown cause remains unknown. Exception: recipient receipt settles only that attempt. Revalidate after a recipient outcome. Source: fixture 2026-11-06.\n'
  const original = header + constraints + 'Repeated explanation. '.repeat(330)
  assert(original.length <= 8000)
  await f.runtime.skillStore!.save(name, { 'SKILL.md': original }, null, false, signal())
  f.runtime.ledger.create('encapsulator', [], [])
  f.onRun(async id => {
    const ctx = f.context(id)
    const baseline = JSON.parse(await f.tools.skill.execute({ action: 'read', name }, ctx))
    assert.equal(baseline.limits.maxLength, 8000)
    assert.equal(baseline.limits.lengthUnit, 'UTF-16 code units')
    assert.equal(baseline.contentLength, original.length)
    assert.equal(baseline.maintenance.headroom, 8000 - original.trim().length)
    assert.equal(baseline.maintenance.preferredAction, 'patch')
    const oversized = original + 'New repeated explanation. '.repeat(80)
    const checked = JSON.parse(await f.tools.skill.execute({ action: 'check', name, revision: baseline.revision, content: oversized }, ctx))
    assert.equal(checked.withinLimit, false)
    assert.equal(checked.overBy, oversized.trim().length - 8000)
    assert.equal(checked.saved, false)
    assert.equal(f.runtime.skillStore!.read(name).revision, baseline.revision)
    assert.equal(f.runtime.ledger.batchFor(id)!.artifacts.length, 0)
    for (const [content, withinLimit, length] of [['😀'.repeat(4000), true, 8000], ['😀'.repeat(4001), false, 8002], ['  ', false, 0]] as const) {
      const boundary = JSON.parse(await f.tools.skill.execute({ action: 'check', name, revision: baseline.revision, content }, ctx))
      assert.equal(boundary.withinLimit, withinLimit)
      assert.equal(boundary.contentLength, length)
    }
    // Real rejected writes, not only preflight: exact feedback on the first and
    // repeated failure, with no persisted correction or artifact to acknowledge.
    for (const draft of [oversized, `  ${oversized}😀  `]) {
      await assert.rejects(f.tools.skill.execute({ action: 'save', name, revision: baseline.revision, content: draft }, ctx), error => {
        const message = (error as Error).message
        assert.match(message, /too_big/)
        assert(message.includes(`contentLength=${draft.trim().length}, maxLength=8000, overBy=${draft.trim().length - 8000}`))
        assert.match(message, /Do not retry an oversized whole save/)
        assert.match(message, /only a successful same-name save\/patch/)
        return true
      })
      assert.equal(f.runtime.skillStore!.read(name).revision, baseline.revision)
      assert.equal(f.runtime.ledger.batchFor(id)!.artifacts.length, 0)
    }
    const consolidated = header + constraints + 'Steps: separate reported tests, active backend build and actual recipient evidence. A passing test is not delivery. Example: missing recipient evidence leaves delivery unknown; counterexample: verified receipt.\n'
    const check = JSON.parse(await f.tools.skill.execute({ action: 'check', name, revision: baseline.revision, content: consolidated }, ctx))
    assert.equal(check.withinLimit, true)
    await f.tools.skill.execute({ action: 'save', name, revision: baseline.revision, content: consolidated }, ctx)
    assert.equal(f.runtime.skillStore!.read(name).files['SKILL.md'].toString(), consolidated.trim())
    assert(skills.getSkillDirectory(name))
    await assert.rejects(f.tools.skill.execute({ action: 'check', name, revision: baseline.revision, content: consolidated }, ctx), /changed since read/)
    await f.tools.result.execute({ status: 'applied', summary: 'Consolidated repeated wording, preserving all scoped conditions. Synthetic fixture only.' }, ctx)
  })
  const id = await f.runtime.run('encapsulator', signal())
  assert.equal(f.runtime.ledger.outcome(String(id))?.status, 'applied')
  assert.equal(f.runtime.ledger.outcome(String(id))?.artifacts, 1)
}))

test('encapsulation prompts expose bounded maintenance and useful small experiments without publication', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace)
  const task = learningTask(f.runtime.ledger.create('encapsulator', [], []))
  assert.match(task, /A separate check is optional size feedback, not a prerequisite/)
  assert.doesNotMatch(task, /eighth|seventh|six exploration rounds/)
  assert.match(task, /consecutive failures without progress/)
  assert.match(task, /8000 UTF-16 code units/)
  assert.match(task, /preserving conditions, exceptions, uncertainty and evidence/)
  assert.match(task, /proven high frequency is not required/)
  const role = (await readFile(new URL('../types/builtin/encapsulator/AGENT.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n')
  assert.match(role, /one concrete\ncostly or error-prone step/)
  assert.match(role, /NOT an installed tool/)
  assert.match(role, /one focused\nconsolidation/)
}))


test('oversize failed skill save is recovered by same-name successful replacement, not size check alone', async t => withTempWorkspace(async workspace => {
  const f = fixture(workspace, 0, new SkillsManager(workspace))
  const batch = f.runtime.ledger.create('encapsulator', [], [])
  f.runtime.ledger.bind(batch.id, 'cron:old')
  f.runtime.ledger.interrupt(batch.id, 'oversize write')
  f.runtime.ledger.bind(batch.id, 'cron:new')
  for (const id of ['cron:old', 'cron:new']) f.records.set(id, { sessionId: id, segmentIndex: 0, projectId: 'a' })
  let action = 'check'
  let name = 'same-lesson'
  let failed = false
  let oldError = ''
  try { await f.tools.skill.execute({ action: 'save', name, revision: '', content: 'x'.repeat(8001) }, f.context('cron:new')) }
  catch (error) { oldError = `Error executing learned_skill: ${(error as Error).message}` }
  assert.match(oldError, /too_big/)
  t.mock.method(f.sessions, 'getHistory', async (id: string) => {
    const old = id === 'cron:old'
    const messages: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'skill', type: 'function', function: { name: 'learned_skill', arguments: JSON.stringify({ action: old ? 'save' : action, name: old ? 'same-lesson' : name }) } }] },
      { role: 'tool', content: old ? oldError : failed ? 'Error executing learned_skill: Patch match must occur exactly once.' : '{"status":"discoverable"}', tool_call_id: 'skill' },
    ]
    return { messages, total: messages.length }
  })
  await assert.rejects(f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true), /too_big/)
  action = 'read'
  await assert.rejects(f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true), /\[learned_skill:same-lesson\].*Error executing learned_skill/)
  action = 'save'
  name = 'different-lesson'
  await assert.rejects(f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true), /too_big/)
  name = 'same-lesson'
  await f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true)
  action = 'patch'
  failed = true
  await assert.rejects(f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true), /exactly once/)
  failed = false
  await f.runtime.inspectEffects(f.runtime.ledger.batchFor('cron:new')!, false, true)
}))


test('legacy ten-deferral pending batch without paused text stays parked after recover; manual selection preserves attempts', async () => withTempWorkspace(async workspace => {
  const f = fixture(workspace, 0)
  const batch = f.runtime.ledger.create('encapsulator', [], [])
  for (let i = 0; i < 10; i++) {
    f.runtime.ledger.bind(batch.id, `cron:legacy-${i}`)
    f.runtime.ledger.interrupt(batch.id, 'retained rejected history reference')
    f.runtime.ledger.defer(batch.id, true)
  }
  const path = projectStoragePath(workspace, '.learning', 'state.v1.json')
  const state = JSON.parse(await readFile(path, 'utf8'))
  delete state.batches[0].retry.paused
  state.batches[0].retry.notBefore = 0
  await writeFile(path, JSON.stringify(state)) // Disposable legacy fixture, never production state.
  const restarted = new LearningRuntime(f.sessions, 'a')
  await restarted.recover()
  assert.equal(restarted.ledger.pending('encapsulator', true), undefined)
  assert.equal(restarted.ledger.select('encapsulator', [], []), undefined)
  assert.equal(restarted.ledger.select('encapsulator', [], [], true)?.id, batch.id)
  assert.equal(restarted.ledger.batch(batch.id).retry!.attempts, 10)
  assert.equal(restarted.ledger.batch(batch.id).attempts.length, 10)
  assert.equal(restarted.ledger.batch(batch.id).state, 'pending')
}))

test('direct save uses last work call, rejects oversized and stale drafts without effects, preserves receipt reserve', async () => withTempWorkspace(async workspace => {
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  const batch = f.runtime.ledger.create('encapsulator', [], [])
  f.runtime.ledger.bind(batch.id, 'cron:bounded')
  f.records.set('cron:bounded', { sessionId: 'cron:bounded', segmentIndex: 0, projectId: 'a' })
  const ctx = f.context('cron:bounded')
  const base = new Tools(workspace)
  base.register(f.tools.skill); base.register(f.tools.result)
  ctx.tools = new SessionTools(base, workspace, ['learned_skill', 'learning_result'])
  ctx.tools.setTrustedLimits({ allowedTools: ['learned_skill', 'learning_result'], inferenceRequests: 8, toolCalls: 4, argumentBytes: 48000 })
  ctx.tools.reserveReceipt('learning_result')
  const name = 'direct-bounded-save'
  const content = `---\nname: ${name}\ndescription: Check evidence before claiming success\n---\nExperimental fixture. Preserve uncertainty and authorization boundaries. Source: synthetic 2026-11-07. Revalidate after observed outcome.`
  const original = await f.runtime.skillStore!.save(name, { 'SKILL.md': content }, null, false, signal())
  assert.match(String(await ctx.tools.execute('learned_skill', { action: 'save', name, revision: original.revision, content: 'x'.repeat(8001) }, ctx)), /8000/)
  assert.match(String(await ctx.tools.execute('learned_skill', { action: 'save', name, revision: '', content }, ctx)), /changed since read/)
  assert.equal(f.runtime.ledger.batch(batch.id).artifacts.length, 0)
  assert.equal(f.runtime.skillStore!.read(name).revision, original.revision)
  const replacement = content + '\nCounterexample: a receipt proves that attempt only.'
  const saved = JSON.parse(String(await ctx.tools.execute('learned_skill', { action: 'save', name, revision: original.revision, content: replacement }, ctx)))
  assert.equal(saved.status, 'discoverable')
  assert.equal(f.runtime.skillStore!.read(name).files['SKILL.md'].toString(), replacement)
  assert(skills.getSkillDirectory(name))
  assert.match(String(await ctx.tools.execute('learned_skill', { action: 'read', name }, ctx)), /receipt capacity/)
  ctx.tools.restrictToReceipt('learning_result')
  const receipt = await ctx.tools.execute('learning_result', { status: 'partial', summary: 'Retained one real fixture effect; failed drafts remain unresolved.' }, ctx)
  assert.doesNotMatch(String(receipt), /^Error:/)
  assert.equal(f.runtime.ledger.batch(batch.id).proposal?.status, 'partial', String(receipt))
  assert.equal(f.runtime.ledger.batch(batch.id).artifacts.length, 1)
}))

test('Wiki publication combines precise source ranges, host readback and recoverable provenance without closing unread scope', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const batch = f.runtime.ledger.create('reflector', [{ sessionId: 'web:source', physicalId: 'source-physical', segmentIndex: 0, offset: 0, end: 5 }], [])
    f.runtime.ledger.bind(batch.id, 'cron:wiki')
    f.records.set('cron:wiki', { sessionId: 'cron:wiki', segmentIndex: 0, projectId: 'a' })
    const context = f.context('cron:wiki')
    const draft = { action: 'save_wiki', path: 'topics/diagnostic-correction.md', revision: '',
      content: '# Diagnostic correction\n\nParent report: detach hypothesis withdrawn; minimal window/UiSelect harness fix retained assertions. Reported 10 pass/1 baseline-conflict failure, not independently verified. Applies to this harness only; revalidate on changed reproduction.',
      summary: 'Parent withdrew detach hypothesis and reported a narrower harness correction; independent acceptance remains unknown.',
      wikiEvidence: [{ sessionId: 'web:source', physicalId: 'source-physical', offset: 2, end: 4 }] }
    await assert.rejects(f.tools.memory.execute({ ...draft, wikiEvidence: [{ sessionId: 'web:source', physicalId: 'source-physical', offset: 2, end: 6 }] }, context), /inside an assigned source/)
    const originalArtifact = f.runtime.ledger.artifact.bind(f.runtime.ledger)
    f.runtime.ledger.artifact = () => { throw new Error('injected journal failure after page write') }
    await assert.rejects(f.tools.memory.execute(draft, context), /injected journal failure/)
    const file = projectStoragePath(workspace, 'memory/topics/diagnostic-correction.md')
    const persisted = await readFile(file, 'utf8')
    assert.match(persisted, /source-physical messages \[2, 4\)/)
    assert.match(persisted, /not independently verified/)
    f.runtime.ledger.artifact = originalArtifact
    const originalEvent = f.tools.appendLog.bind(f.tools)
    f.tools.appendLog = () => { throw new Error('injected event failure') }
    await assert.rejects(f.tools.memory.execute(draft, context), /injected event failure/)
    f.tools.appendLog = originalEvent
    const recovered = new LearningTools(f.runtime)
    const receipt = JSON.parse(String(await recovered.memory.execute(draft, context)))
    assert.equal(receipt.verified, true)
    await recovered.memory.execute(draft, context)
    const savedBatch = f.runtime.ledger.batchFor(context.sessionId)!
    assert.equal(savedBatch.artifacts.length, 1)
    assert.equal(savedBatch.events.length, 1)
    assert.equal(savedBatch.proposal, undefined, 'a page save does not claim complete review or advance the cursor')
    await f.runtime.verify(savedBatch, false)
    await assert.rejects(recovered.result.execute({ status: 'no_change', summary: 'Duplicate' }, context), /persisted effects/)
    await writeFile(file, persisted + '\nConcurrent useful content\n')
    await assert.rejects(recovered.memory.execute(draft, context), /changed since read/)
    await assert.rejects(f.runtime.verify(savedBatch, false), /changed after writing/)
    assert.match(await readFile(file, 'utf8'), /Concurrent useful content/)
    const latest = JSON.parse(String(await recovered.memory.execute({ action: 'read_wiki', path: draft.path }, context)))
    await recovered.memory.execute({ ...draft, revision: latest.revision, content: draft.content + '\n\nConcurrent useful content' }, context)
    await f.runtime.verify(f.runtime.ledger.batchFor(context.sessionId)!, false)
    await recovered.result.execute({ status: 'partial', summary: 'Correction persisted and host verified. Messages [0,2) and [4,5) remain unread; no acceptance established.' }, context)
    assert.equal(f.runtime.ledger.batchFor(context.sessionId)!.proposal!.status, 'partial')
  })
})

test('Wiki save failures remain receipt blockers until a same-page save succeeds; permissions and path boundaries remain unchanged', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const batch = f.runtime.ledger.create('reflector', [{ sessionId: 'web:source', physicalId: 'source', segmentIndex: 0, offset: 0, end: 5 }], [])
    f.runtime.ledger.bind(batch.id, 'cron:audit')
    f.records.set('cron:audit', { sessionId: 'cron:audit', segmentIndex: 0, projectId: 'a' })
    const context = f.context('cron:audit')
    const draft = { action: 'save_wiki', path: 'topics/trust-boundary.md', revision: '', content: '# Boundary\nParent-reported limitation; not a reset procedure.', summary: 'Retain the parent-reported identity deletion limitation.', wikiEvidence: [{ sessionId: 'web:source', physicalId: 'source', offset: 1, end: 3 }] }
    await assert.rejects(f.tools.memory.execute(draft, { ...context, projectId: 'foreign' }), /owning Project/)
    await assert.rejects(f.tools.memory.execute(draft, { ...context, remoteWorkdir: {} } as ExecutionContext), /owning Project/)
    for (const path of ['events/test.md', 'sessions/test.md', '../topics/test.md', 'decisions/test.md']) {
      await assert.rejects(f.tools.memory.execute({ ...draft, path }, context))
    }
    const messages: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'save', type: 'function', function: { name: 'learning_memory', arguments: JSON.stringify(draft) } }] },
      { role: 'tool', tool_call_id: 'save', content: 'Error: injected persistence failure' },
    ]
    f.sessions.getHistory = async () => ({ messages, total: messages.length })
    await assert.rejects(f.tools.result.execute({ status: 'no_change', summary: 'No useful change' }, context), /injected persistence failure/)
    await f.tools.memory.execute(draft, context)
    await assert.rejects(f.tools.result.execute({ status: 'applied', summary: 'Saved' }, context), /injected persistence failure/)
    messages.push({ role: 'assistant', content: '', tool_calls: [{ id: 'retry', type: 'function', function: { name: 'learning_memory', arguments: JSON.stringify(draft) } }] },
      { role: 'tool', tool_call_id: 'retry', content: JSON.stringify({ verified: true }) })
    await f.tools.result.execute({ status: 'applied', summary: 'Source-scoped limitation saved and verified; no deployment claim.' }, context)
    assert.equal(f.runtime.ledger.batchFor(context.sessionId)!.proposal!.status, 'applied')
  })
})

test('Wiki reread/edit/save merges managed provenance once and requires exact physical segments', async () => {
  await withTempWorkspace(async workspace => {
    const f = fixture(workspace)
    const sources = ['physical-first', 'physical-second'].map((physicalId, segmentIndex) => ({
      sessionId: 'web:source', physicalId, segmentIndex, offset: 0, end: 5,
    }))
    const batch = f.runtime.ledger.create('reflector', sources, [])
    f.runtime.ledger.bind(batch.id, 'cron:segments')
    const context = f.context('cron:segments')
    const draft = { action: 'save_wiki', path: 'topics/segment-evidence.md', revision: '',
      content: '# Scoped evidence\nA reported correction.', summary: 'Retain the scoped correction.',
      wikiEvidence: [{ sessionId: 'web:source', physicalId: 'physical-second', offset: 1, end: 3 }] }
    await assert.rejects(f.tools.memory.execute({ ...draft, wikiEvidence: [{ sessionId: 'web:source', offset: 1, end: 3 }] }, context))
    await assert.rejects(f.tools.memory.execute({ ...draft, wikiEvidence: [{ ...draft.wikiEvidence[0], physicalId: 'unassigned-segment' }] }, context), /inside an assigned source/)
    await f.tools.memory.execute(draft, context)
    const read = async () => JSON.parse(String(await f.tools.memory.execute({ action: 'read_wiki', path: draft.path }, context)))
    let page = await read()
    assert.match(page.content, /physical-second messages \[1, 3\)/)
    assert.doesNotMatch(page.content, /physical-first/)
    // Normal full-content roundtrip, with a second segment at identical logical offsets.
    await f.tools.memory.execute({ ...draft, revision: page.revision,
      content: page.content.replace('A reported correction.', 'A reported correction with its condition.'),
      wikiEvidence: [{ ...draft.wikiEvidence[0], physicalId: 'physical-first' }] }, context)
    for (let i = 0; i < 3; i++) {
      page = await read()
      await f.tools.memory.execute({ ...draft, revision: page.revision,
        content: page.content.replace('Scoped evidence', `Scoped evidence ${i}`) }, context)
    }
    page = await read()
    assert.equal(page.content.match(/## Learning provenance/g)?.length, 1)
    assert.equal(page.content.match(/<!-- shadow:learning-provenance:start -->/g)?.length, 1)
    assert.equal(page.content.match(/physical-first messages/g)?.length, 1)
    assert.equal(page.content.match(/physical-second messages/g)?.length, 1)
    assert.match(page.content, /correction with its condition/)
    // Upgrade the previous unmarked generated format without duplicating metadata.
    const file = projectStoragePath(workspace, `memory/${draft.path}`)
    await writeFile(file, page.content.replace('<!-- shadow:learning-provenance:start -->\n', '')
      .replace('\n<!-- shadow:learning-provenance:end -->', ''))
    page = await read()
    await f.tools.memory.execute({ ...draft, revision: page.revision, content: page.content }, context)
    page = await read()
    assert.equal(page.content.match(/## Learning provenance/g)?.length, 1)
    assert.equal(page.content.match(/physical-first messages/g)?.length, 1)
    assert.equal(page.content.match(/physical-second messages/g)?.length, 1)
    // Even a body-only replacement retains the previous exact source references.
    await f.tools.memory.execute({ ...draft, revision: page.revision, content: '# Body only\nStill scoped.' }, context)
    page = await read()
    assert.equal(page.content.match(/physical-first messages/g)?.length, 1)
    assert.equal(page.content.match(/physical-second messages/g)?.length, 1)
    assert.equal(page.content.match(/## Learning provenance/g)?.length, 1)
  })
})


test('exact lesson corrections preserve unrelated evidence and all save boundaries', async () => withTempWorkspace(async workspace => {
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  const name = 'targeted-correction'
  const original = `---\nname: ${name}\ndescription: Test scoped maintenance\n---\nRequire obsolete entity.\nNever widen authorization.\nSource: fixture.\nRepeated repeated\n` + 'Evidence. '.repeat(760)
  await f.runtime.skillStore!.save(name, { 'SKILL.md': original }, null, false, signal())
  f.runtime.ledger.create('encapsulator', [], [])
  f.onRun(async id => {
    const ctx = f.context(id)
    const baseline = JSON.parse(await f.tools.skill.execute({ action: 'read', name }, ctx))
    const patch = { action: 'patch', name, revision: baseline.revision, match: 'Require obsolete entity.', replacement: 'Use current policy.' }
    for (const [change, error] of [
      [{ match: 'not present' }, /exactly once/], [{ match: 'Evidence.' }, /exactly once/],
      [{ match: '' }, /at least 1/], [{ revision: '' }, /changed since read/],
      [{ replacement: 'x'.repeat(8000) }, /8000/],
      [{ match: `name: ${name}`, replacement: 'name: wrong-name' }, /standalone lesson/],
      [{ match: 'description: Test scoped maintenance', replacement: 'description: Test scoped maintenance\nadmin: true' }, /standalone lesson/],
    ] as const) {
      await assert.rejects(f.tools.skill.execute({ ...patch, ...change }, ctx), error)
      assert.equal(f.runtime.skillStore!.read(name).revision, baseline.revision)
      assert.equal(f.runtime.ledger.batchFor(id)!.artifacts.length, 0)
    }
    await f.tools.skill.execute(patch, ctx)
    const saved = f.runtime.skillStore!.read(name)
    assert.equal(saved.files['SKILL.md'].toString(), original.replace(patch.match, patch.replacement).trim())
    assert(skills.getSkillDirectory(name))
    await assert.rejects(f.tools.skill.execute(patch, ctx), /changed since read/)
    await f.tools.skill.execute({ ...patch, revision: saved.revision, match: 'Repeated repeated\n', replacement: '' }, ctx)
    assert(!f.runtime.skillStore!.read(name).files['SKILL.md'].toString().includes('Repeated repeated'))
    const beforePeer = f.runtime.skillStore!.read(name)
    const peerContent = beforePeer.files['SKILL.md'].toString() + '\nPeer evidence retained.'
    await f.runtime.skillStore!.save(name, { 'SKILL.md': peerContent }, beforePeer.revision, false, signal())
    await assert.rejects(f.tools.skill.execute({ ...patch, revision: beforePeer.revision, match: 'Use current policy.', replacement: 'Use adopted policy.' }, ctx), /changed since read/)
    const refreshed = JSON.parse(await f.tools.skill.execute({ action: 'read', name }, ctx))
    await f.tools.skill.execute({ ...patch, revision: refreshed.revision, match: 'Use current policy.', replacement: 'Use adopted policy.' }, ctx)
    assert.match(f.runtime.skillStore!.read(name).files['SKILL.md'].toString(), /Peer evidence retained/)
    await f.tools.result.execute({ status: 'applied', summary: 'Corrected obsolete fixture requirement, retained evidence and safety; optional expansion deferred.' }, ctx)
  })
  await f.runtime.run('encapsulator', signal())
}))

test('partial retry can defer old attestations but success requires explicit reconciliation and fresh read', async () => withTempWorkspace(async workspace => {
  const { fingerprint } = await import('./ledger.ts')
  const f = fixture(workspace), ledger = f.runtime.ledger
  const batch = ledger.create('reflector', [], [])
  const path = 'memory/topics/evolved.md', current = '# Newer correction'
  const reconciliation = { path, priorRevision: fingerprint('old'), currentRevision: fingerprint(current), outcome: 'superseded', reason: 'Correction replaced original.' }
  const read = { action: 'read_wiki', path: 'topics/evolved.md' }
  const receipt = { status: 'applied', summary: 'Correction retained', artifactReconciliations: [reconciliation] }
  await mkdir(join(workspace, 'memory/topics'), { recursive: true })
  await mkdir(join(workspace, 'memory/events'), { recursive: true })
  await writeFile(join(workspace, path), current)
  for (const id of ['cron:first', 'cron:second', 'cron:third']) f.records.set(id, { sessionId: id, segmentIndex: 0, projectId: 'a' })
  ledger.bind(batch.id, 'cron:first')
  ledger.artifact(batch.id, { path, kind: 'memory', revision: reconciliation.priorRevision })
  ledger.log(batch.id, { id: 'provenance', path: 'memory/events/test.jsonl', origin: 'web:source', when: '2026-11-12', who: 'assistant', what: 'preserved correction' })
  await writeFile(join(workspace, 'memory/events/test.jsonl'), JSON.stringify(ledger.batch(batch.id).events[0]) + '\n')
  await f.tools.memory.execute(read, f.context('cron:first'))
  await f.tools.result.execute({ ...receipt, status: 'partial' }, f.context('cron:first'))
  ledger.complete(batch.id)
  ledger.bind(batch.id, 'cron:second')
  const second = f.context('cron:second')
  await assert.rejects(f.tools.result.execute({ status: 'applied', summary: 'Done' }, second), /changed after writing/)
  await assert.rejects(f.tools.result.execute(receipt, second), /fresh read_wiki/)
  await f.tools.result.execute({ status: 'partial', summary: 'Unread history and page' }, second)
  assert.deepEqual(ledger.batch(batch.id).artifactReconciliations, [])
  ledger.complete(batch.id)
  ledger.bind(batch.id, 'cron:third')
  await f.tools.memory.execute(read, f.context('cron:third'))
  await f.tools.result.execute(receipt, f.context('cron:third'))
  await f.runtime.verify(ledger.batch(batch.id))
}))

test('historical Wiki effects reconcile explicitly without rewriting newer content', async () => {
  await withTempWorkspace(async workspace => {
    const { fingerprint } = await import('./ledger.ts')
    const f = fixture(workspace)
    f.onRun(async id => {
      const ctx = f.context(id), batch = f.runtime.ledger.batchFor(id)!
      const path = 'memory/topics/evolved.md', file = join(workspace, path)
      await mkdir(join(workspace, 'memory/topics'), { recursive: true })
      const old = '# Evolved\n\nEarlier assistant claim.', current = '# Evolved\n\nLatest human correction supersedes the earlier claim.'
      const priorRevision = fingerprint(old), currentRevision = fingerprint(current)
      f.runtime.ledger.artifact(batch.id, { path, kind: 'memory', revision: priorRevision })
      await writeFile(file, current)
      const reconciliation = { path, priorRevision, currentRevision, outcome: 'superseded' as const, reason: 'Latest human correction supersedes earlier assistant claim.' }
      const receipt = { status: 'applied', summary: 'Retained newer correction without restoring old content.', artifactReconciliations: [reconciliation] }
      await assert.rejects(f.tools.result.execute(receipt, ctx), /fresh read_wiki/)
      await f.tools.memory.execute({ action: 'read_wiki', path: 'topics/evolved.md' }, ctx)
      await assert.rejects(f.tools.result.execute({ ...receipt, artifactReconciliations: [reconciliation, reconciliation] }, ctx), /Duplicate artifact/)
      await assert.rejects(f.tools.result.execute({ ...receipt, status: 'no_change' }, ctx), /persisted effects/)
      f.runtime.ledger.log(batch.id, { id: 'provenance', path: 'memory/events/test.jsonl', origin: 'web:source', when: '2026-11-12', who: 'assistant', what: 'preserved correction' })
      await mkdir(join(workspace, 'memory/events'), { recursive: true })
      await writeFile(join(workspace, 'memory/events/test.jsonl'), JSON.stringify(f.runtime.ledger.batch(batch.id).events[0]) + '\n')
      await writeFile(file, 'changed after read')
      await assert.rejects(f.tools.result.execute(receipt, ctx), /changed after writing/)
      await rm(file)
      await assert.rejects(f.runtime.verify({ ...f.runtime.ledger.batch(batch.id), artifactReconciliations: [reconciliation] }, false), /verification failed/)
      await writeFile(file, '')
      await assert.rejects(f.runtime.verify({ ...f.runtime.ledger.batch(batch.id), artifactReconciliations: [{ ...reconciliation, currentRevision: fingerprint('') }] }, false), /changed after writing/)
      await writeFile(file, current)
      await f.tools.result.execute(receipt, ctx)
      const restored = new LearningLedger(workspace, 'a').batch(batch.id)
      assert.equal(restored.artifacts[0].revision, priorRevision)
      assert.deepEqual(restored.artifactReconciliations, [reconciliation])
      await f.runtime.verify(restored, false)
      assert.equal(await readFile(file, 'utf8'), current)
      await assert.rejects(f.tools.result.execute(receipt, ctx), /already submitted/)
    })
    await f.runtime.run('reflector', signal())
  })
})


for (const oldStatus of ['partial', 'blocked'] as const) test(`explicit correction queue replaces old ${oldStatus} receipt through actual learning_result applied`, async () => withTempWorkspace(async workspace => {
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  const name = 'queued-correction'
  await f.runtime.skillStore!.save(name, { 'SKILL.md': `---\nname: ${name}\ndescription: Review obsolete guidance safely\n---\nOld requirement. Keep safety constraints.` }, null, false, signal())
  const revision = f.runtime.skillStore!.read(name).revision!
  const ref = 'v:memory/topics/correction.md'
  const batch = f.runtime.ledger.create('encapsulator', [], [{ id: 'correction-log', path: 'memory/events/day.jsonl', origin: ref, when: 'then', who: 'fixture', what: 'Correct obsolete requirement', refs: [ref] }])
  f.runtime.ledger.bind(batch.id, 'cron:old')
  f.records.set('cron:old', { sessionId: 'cron:old', segmentIndex: 0, projectId: 'a' })
  f.runtime.ledger.propose(batch.id, oldStatus, `Failed oversized save of ${name}`)
  f.runtime.ledger.complete(batch.id)
  assert.equal(f.runtime.ledger.batch(batch.id).proposal!.status, oldStatus)
  for (let i = 0; i < 3; i++) f.runtime.ledger.defer(batch.id, true)
  const request = { batchId: batch.id, target: name, revision, correction: 'Replace Old requirement with Current requirement; retain constraints', evidence: [ref], changed: 'Exact patch support now available' }
  assert.throws(() => f.runtime.queueCorrection({ ...request, revision: '0'.repeat(64) }), /revision/)
  assert.throws(() => f.runtime.queueCorrection({ ...request, evidence: ['v:unassigned'] }), /assigned reference/)
  const command = createLearnCommand(f.sessions, async () => assert.fail('queue must not manual-trigger'), value => f.runtime.queueCorrection(value))
  assert.match(await command.execute({} as SlashCommandContext, `recover ${JSON.stringify(request)}`), /not executed/)
  assert.throws(() => f.runtime.queueCorrection(request), /already queued/)
  const restarted = new LearningLedger(workspace, 'a')
  assert.equal(restarted.batch(batch.id).correctionRecovery?.admitted, false)
  assert.equal(restarted.profileBatches('encapsulator')[0].parked, false)
  assert.equal(restarted.batch(batch.id).proposal!.status, oldStatus)
  assert.deepEqual(restarted.logsFor('encapsulator', batch.inputEvents), [])
  assert.equal(restarted.pending('soulReflector', true), undefined)
  f.onRun(async id => {
    const current = f.runtime.ledger.batchFor(id)!
    assert.equal(current.id, batch.id)
    assert.match(learningTask(current), /Explicit bounded correction recovery/)
    assert(learningTask(current).includes(ref))
    assert.match(current.correctionRecovery!.originalFailure, /oversized/)
    // Normal bind removes the previous proposal; its failure remains captured
    // in the request/outcome. No test-side ledger mutation is needed.
    assert.equal(current.proposal, undefined)
    assert.equal(f.runtime.ledger.outcome('cron:old')!.status, oldStatus)
    await assert.rejects(f.tools.result.execute({ status: 'no_change', summary: 'read only is insufficient' }, f.context(id)), /same-name/)
    const read = JSON.parse(await f.tools.skill.execute({ action: 'read', name }, f.context(id)))
    await f.tools.skill.execute({ action: 'patch', name, revision: read.revision, match: 'Old requirement.', replacement: 'Current requirement.' }, f.context(id))
    await assert.rejects(f.tools.result.execute({ status: 'no_change', summary: 'cannot hide persisted patch' }, f.context(id)), /persisted effects/)
    await f.tools.result.execute({ status: 'applied', summary: 'Corrected obsolete requirement with safety intact' }, f.context(id))
    assert.equal(f.runtime.ledger.batchFor(id)!.proposal!.status, 'applied')
  })
  const originalNow = Date.now
  Date.now = () => originalNow() + 4_000_000
  try { await f.runtime.run('encapsulator', signal()) } finally { Date.now = originalNow }
  const done = f.runtime.ledger.batch(batch.id)
  assert.equal(done.state, 'done')
  assert.equal(done.retry!.attempts, 3)
  assert.equal(done.correctionRecovery!.admitted, true)
  assert.notEqual(f.runtime.skillStore!.read(name).revision, revision)
  const stored = f.runtime.skillStore!.read(name).files['SKILL.md']!.toString()
  assert.match(stored, /Current requirement\. Keep safety constraints\./)
  assert.doesNotMatch(stored, /Old requirement/)
  assert.throws(() => f.runtime.queueCorrection({ ...request, revision: f.runtime.skillStore!.read(name).revision!, changed: 'another version' }), /parked/)
}))

test('bounded correction preserves parked work across restart and cannot refill on new evidence', async () => withTempWorkspace(async workspace => {
  const ledger = new LearningLedger(workspace, 'a')
  const batch = ledger.create('encapsulator', [], [{ id: 'old', path: 'memory/events/day.jsonl', origin: 'fixture', when: 'then', who: 'fixture', what: 'Correction', refs: ['v:memory/topics/a.md'] }])
  ledger.bind(batch.id, 'old')
  ledger.interrupt(batch.id, 'old failure')
  // Non-retryable legacy work can be parked without any human-readable pause.
  for (let i = 0; i < 3; i++) ledger.defer(batch.id, true)
  const request = { batchId: batch.id, target: 'existing-lesson', revision: 'a'.repeat(64), correction: 'Correct obsolete instruction', evidence: ['v:memory/topics/a.md'], changed: 'new deployed capability' }
  ledger.queueCorrection(request)
  const restarted = new LearningLedger(workspace, 'a')
  // Advance time without rewriting ledger: recovery must use normal cooldown.
  const now = Date.now
  Date.now = () => now() + 4_000_000
  try {
    assert.equal(restarted.select('encapsulator', [], [{ ...batch.inputEvents[0], id: 'fresh' }])!.id, batch.id)
    restarted.bind(batch.id, 'recovery')
    restarted.interrupt(batch.id, 'correction still failed')
    const again = new LearningLedger(workspace, 'a')
    assert.equal(again.pending('encapsulator', true), undefined)
    assert.throws(() => again.bind(batch.id, 'manual'), /spent/)
    assert.throws(() => again.queueCorrection({ ...request, changed: 'newer evidence' }), /spent/)
    assert.equal(again.batch(batch.id).inputEvents[0].id, 'old')
    assert.equal(again.batch(batch.id).attempts.length, 2)
  } finally { Date.now = now }
}))


test('queued target revision drift closes visibly without dispatch or fabricated admission', async () => withTempWorkspace(async workspace => {
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  const name = 'drift-correction'
  const content = `---\nname: ${name}\ndescription: Check revision before correction\n---\nOld guidance.`
  const store = f.runtime.skillStore!
  await store.save(name, { 'SKILL.md': content }, null, false, signal())
  const revision = store.read(name).revision!
  const log = { id: 'drift', path: 'memory/events/day.jsonl', origin: 'fixture', when: 'then', who: 'fixture', what: 'Correction', refs: ['v:memory/topics/drift.md'] }
  const wrong = f.runtime.ledger.create('soulReflector', [], [log])
  for (let i = 0; i < 3; i++) f.runtime.ledger.defer(wrong.id, true)
  const request = { batchId: wrong.id, target: name, revision, correction: 'Correct obsolete guidance', evidence: log.refs, changed: 'Patch available' }
  assert.throws(() => f.runtime.queueCorrection(request), /encapsulator/)
  const batch = f.runtime.ledger.create('encapsulator', [], [log])
  f.runtime.ledger.interrupt(batch.id, 'retained failure')
  for (let i = 0; i < 3; i++) f.runtime.ledger.defer(batch.id, true)
  f.runtime.queueCorrection({ ...request, batchId: batch.id })
  await store.save(name, { 'SKILL.md': content + ' Peer change.' }, revision, false, signal())
  const now = Date.now
  Date.now = () => now() + 4_000_000
  try { await assert.rejects(f.runtime.run('encapsulator', signal()), /revision changed/) } finally { Date.now = now }
  const retained = new LearningLedger(workspace, 'a').batch(batch.id)
  assert.equal(f.started.length, 0)
  assert.equal(retained.correctionRecovery!.admitted, false)
  assert.match(retained.correctionRecovery!.closedReason!, /review required/)
  assert.equal(retained.state, 'pending')
  assert.equal(retained.attempts.length, 0)
}))


test('encapsulation reserves publication and corrective receipt after a read burst; retry resolves exactly the unsaved target', async () => withTempWorkspace(async workspace => {
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  const log = { id: 'input', path: 'memory/events/day.jsonl', origin: 'fixture', when: 'then', who: 'fixture', what: 'Correction' }
  const batch = f.runtime.ledger.create('encapsulator', [], [log])
  const path = 'skills/first/SKILL.md'
  const item = { inputId: log.id, path, next: 'Fix the exception for silent responses' }
  const draft = (name: string) => ({ name, action: 'save', revision: '', content: `---\nname: ${name}\ndescription: Experimental example\n---\nVerify response. Source: synthetic.` })
  const id = 'cron:burst'
  f.runtime.ledger.bind(batch.id, id)
  f.records.set(id, { sessionId: id, projectId: 'a', segmentIndex: 0 })
  const base = new Tools(workspace)
  base.register(f.tools.skill); base.register(f.tools.result)
  const ctx = f.context(id)
  const tools = ctx.tools = new SessionTools(base, workspace, ['learned_skill', 'learning_result'])
  tools.setTrustedLimits(LEARNING_LIMITS.encapsulator)
  tools.tightenAutomationBudget({ maxToolCalls: 24 })
  tools.reserveReceipt('learning_result')
  for (let i = 0; i < 20; i++) assert.match(String(await tools.execute('learned_skill', { action: 'read', name: 'first' }, ctx)), /headroom/)
  assert(tools.needsSaveBoundary)
  assert.match(String(await tools.execute('learned_skill', { action: 'check', name: 'first' }, ctx)), /Exploration limit/)
  tools.restrictToSaving()
  assert.match(String(await tools.execute('learned_skill', { action: 'read', name: 'first' }, ctx)), /saving boundary/)
  for (const name of ['first', 'second']) assert.match(String(await tools.execute('learned_skill', draft(name), ctx)), /discoverable/)
  assert.match(String(await tools.execute('learned_skill', draft('third'), ctx)), /receipt capacity/)
  assert.match(String(await tools.execute('learning_result', { status: 'no_change', summary: 'wrong' }, ctx)), /persisted effects/)
  tools.restrictToReceipt('learning_result')
  const receipt = await tools.execute('learning_result', { status: 'partial', summary: 'Still missing one exception', remaining: [item] }, ctx)
  assert.equal(f.runtime.ledger.complete(batch.id).status, 'partial', String(receipt))
  const runtime = new LearningRuntime(f.sessions, 'a', skills)
  const retry = new LearningTools(runtime)
  const view = runtime.ledger.profileBatches('encapsulator')[0]
  assert.equal(view.artifacts, 2)
  view.attempts.pop()
  assert.deepEqual(runtime.ledger.profileBatches('encapsulator')[0].attempts, [id])
  const dispositions = [{ path, outcome: 'published', reason: 'New exception verified' }]
  f.onRun(async attempt => {
    const context = f.context(attempt)
    assert.match(f.started.at(-1)!.task!, /Fix the exception/)
    await assert.rejects(retry.result.execute({ status: 'applied', summary: 'already saved' }, context), /Unresolved encapsulation/)
    await assert.rejects(retry.result.execute({ status: 'applied', summary: 'wrong revision', dispositions }, context), /new same-target/)
    await assert.rejects(retry.result.execute({ status: 'partial', summary: 'duplicate', remaining: [item] }, context), /retained automatically/)
    await assert.rejects(retry.result.execute({ status: 'partial', summary: 'bad id', remaining: [{ ...item, inputId: 'unknown' }] }, context), /assigned inputId/)
    const read = JSON.parse(await retry.skill.execute({ action: 'read', name: 'first' }, context))
    await retry.skill.execute({ action: 'patch', name: 'first', revision: read.revision, match: 'Verify response.', replacement: 'Verify response except silent mode.' }, context)
    await retry.result.execute({ status: 'applied', summary: 'Done', dispositions }, context)
  })
  await runtime.run('encapsulator', signal())
  const done = runtime.ledger.batch(batch.id)
  assert.equal(done.state, 'done')
  assert.equal(done.artifacts.length, 2)
  assert.equal(done.encapsulationPending, undefined)
  assert.deepEqual(done.encapsulationDispositions, dispositions)
  assert.deepEqual(runtime.ledger.logsFor('encapsulator', [log]), [])
}))


test('receiptless interruption rebuilds deduplicated audit gaps; crashed admissions never renew the cap', async t => withTempWorkspace(async workspace => {
  const f = fixture(workspace, 0)
  const batch = f.runtime.ledger.create('encapsulator', [], [])
  f.runtime.ledger.bind(batch.id, 'cron:lost')
  f.records.set('cron:lost', { sessionId: 'cron:lost', projectId: 'a', segmentIndex: 0 })
  const calls = [1, 2].flatMap((i): ChatMessage[] => [
    { role: 'assistant', content: '', tool_calls: [{ id: String(i), type: 'function', function: { name: 'learned_skill', arguments: JSON.stringify({ action: 'save', name: 'missing', content: 'not-for-replay' }) } }] },
    { role: 'tool', tool_call_id: String(i), content: 'Error: Learning work budget exhausted' },
  ])
  t.mock.method(f.sessions, 'getHistory', async (id: string) => id === 'cron:lost' ? { messages: calls, total: calls.length } : { messages: [], total: 0 })
  const runtime = new LearningRuntime(f.sessions, 'a')
  await runtime.recover()
  const tools = new LearningTools(runtime)
  f.onRun(async attempt => {
    assert.equal(f.started[0].task!.match(/learned_skill:missing/g)?.length, 1)
    assert.doesNotMatch(f.started[0].task!, /not-for-replay/)
    await assert.rejects(tools.result.execute({ status: 'no_change', summary: 'all done' }, f.context(attempt)), /Unresolved learning tool failure/)
    await tools.result.execute({ status: 'partial', summary: 'Still missing' }, f.context(attempt))
  })
  await assert.rejects(runtime.run('encapsulator', signal()), /partial: Still missing/)
  assert.equal(runtime.ledger.profileBatches('encapsulator')[0].parked, false)
  runtime.ledger.bind(batch.id, 'cron:third')
  const restarted = new LearningRuntime(f.sessions, 'a')
  await restarted.recover()
  const view = restarted.ledger.profileBatches('encapsulator')[0]
  assert.equal(view.parked, true)
  assert.equal(view.attempts.length, 3)
  assert.equal(restarted.ledger.pending('encapsulator', true), undefined)
  assert.throws(() => restarted.ledger.queueCorrection({ batchId: batch.id, target: 'missing', revision: 'a'.repeat(64),
    correction: 'Synthetic correction', evidence: ['v:memory/topics/fixture.md'], changed: 'New evidence' }), /three deferrals/)
  restarted.ledger.exclude(batch.id, 'fixture')
  assert.deepEqual(restarted.ledger.profileBatches('encapsulator'), [])
}))


test('interrupted success does not retire carried items or turn partial into acknowledgement', async () => withTempWorkspace(async workspace => {
  const ledger = new LearningLedger(workspace, 'a')
  const path = 'skills/unfinished/SKILL.md'
  const input = { id: 'one', path: 'memory/events/day.jsonl', origin: 'fixture', when: 'then', who: 'fixture', what: 'Correction' }
  const batch = ledger.create('encapsulator', [], [input])
  ledger.bind(batch.id, 'cron:initial')
  ledger.propose(batch.id, 'partial', 'deferred target', undefined, undefined, undefined,
    { remaining: [{ inputId: input.id, path, next: 'Check current evidence' }] })
  ledger.complete(batch.id)
  ledger.bind(batch.id, 'cron:proposed')
  const dispositions = [{ path, outcome: 'duplicate' as const, reason: 'Same current guidance' }]
  assert.throws(() => ledger.propose(batch.id, 'no_change', 'Already covered', undefined, undefined, undefined, { dispositions }), /fresh target read/)
  ledger.propose(batch.id, 'no_change', 'Already covered', undefined, undefined, undefined,
    { dispositions: [{ ...dispositions[0], readRevision: 'a'.repeat(64) }] })
  const f = fixture(workspace, 0)
  await f.runtime.recover()
  const reopened = f.runtime.ledger
  assert.equal(reopened.outcome('cron:initial')?.status, 'partial')
  assert.equal(reopened.outcome('cron:proposed')?.status, 'blocked')
  assert.equal(reopened.batch(batch.id).state, 'pending')
  reopened.bind(batch.id, 'cron:retry')
  assert.equal(reopened.batch(batch.id).encapsulationPending?.[0].path, path)
  assert.throws(() => reopened.propose(batch.id, 'no_change', 'Omitted pending work'), /Unresolved encapsulation/)
}))

for (const kind of ['skill', 'decision'] as const) test(`encapsulation ${kind}: exact fresh read required, drift blocks proposal and restart acknowledgement`, async () => withTempWorkspace(async workspace => {
  const skills = new SkillsManager(workspace)
  const f = fixture(workspace, 0, skills)
  const name = 'test-target'
  const path = kind === 'skill' ? `skills/${name}/SKILL.md` : `memory/decisions/${name}.md`
  const input = { id: 'source', path: 'memory/events/day.jsonl', origin: 'fixture', when: 'then', who: 'fixture', what: 'Correction' }
  const ledger = f.runtime.ledger
  const batch = ledger.create('encapsulator', [], [input])
  const tool = kind === 'skill' ? f.tools.skill : f.tools.memory
  const update = async (value: string) => {
    if (kind === 'skill') {
      const store = f.runtime.skillStore!
      await store.save(name, { 'SKILL.md': `---\nname: ${name}\ndescription: Synthetic example\n---\n${value}` }, store.read(name).revision, false, signal())
    } else {
      await mkdir(projectStoragePath(workspace, 'memory/decisions'), { recursive: true })
      await writeFile(projectStoragePath(workspace, path), value)
    }
  }
  const initial = 'cron:old', attempt = 'cron:current'
  for (const sessionId of [initial, attempt]) f.records.set(sessionId, { sessionId, projectId: 'a', segmentIndex: 0, executionStatus: 'completed' })
  ledger.bind(batch.id, initial)
  await f.tools.result.execute({ status: 'partial', summary: 'Target pending', remaining: [{ path, next: 'Recheck earlier guidance', inputId: input.id }] }, f.context(initial))
  ledger.complete(batch.id)
  ledger.bind(batch.id, attempt)
  const ctx = f.context(attempt)
  const entry = { path, outcome: 'duplicate', reason: 'Covered by earlier guidance' }
  const result = (override = {}) => f.tools.result.execute({ status: 'no_change', summary: 'No change', dispositions: [{ ...entry, ...override }] }, ctx)
  await assert.rejects(result(), /fresh target read/)
  await assert.rejects(result({ readRevision: 'a'.repeat(64) }), /readRevision/)
  await tool.execute({ action: 'read', name }, ctx)
  await assert.rejects(result({ outcome: 'unsupported' }), /fresh target read/)
  await update('first version')
  await tool.execute({ action: 'read', name: 'other' }, ctx)
  await assert.rejects(result({ outcome: 'superseded' }), /fresh target read/)
  await tool.execute({ action: 'read', name }, ctx)
  await update('second version')
  await assert.rejects(result(), /Disposition target changed/)
  await tool.execute({ action: 'read', name }, ctx)
  await result()
  assert(ledger.batch(batch.id).encapsulationDispositions?.[0].readRevision)
  await update('third version')
  const restarted = new LearningRuntime(f.sessions, 'a', skills)
  await restarted.recover()
  assert.equal(restarted.ledger.batch(batch.id).state, 'pending')
  assert.equal(restarted.ledger.batch(batch.id).encapsulationPending?.[0].path, path)
  assert.match(restarted.ledger.outcome(attempt)!.summary, /Disposition target changed/)
  const retry = new LearningTools(restarted)
  const final = 'cron:retry'
  f.records.set(final, { sessionId: final, projectId: 'a', segmentIndex: 0, executionStatus: 'completed' })
  restarted.ledger.bind(batch.id, final)
  const receipt = { status: 'no_change', summary: 'Already covered', dispositions: [entry] }
  await assert.rejects(retry.result.execute(receipt, f.context(final)), /fresh target read/)
  await (kind === 'skill' ? retry.skill : retry.memory).execute({ action: 'read', name }, f.context(final))
  await retry.result.execute(receipt, f.context(final))
  const stable = new LearningRuntime(f.sessions, 'a', skills)
  await stable.recover()
  assert.equal(stable.ledger.batch(batch.id).state, 'done')
  assert.equal(stable.ledger.outcome(final)!.status, 'no_change')
}))
