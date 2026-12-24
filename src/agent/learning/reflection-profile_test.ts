import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { LearningLedger } from './ledger.ts'
import { RecallIndex } from '../../sessions/recall-index.ts'
import { LearningSignals } from '../../sessions/learning-signals.ts'
import { AutomationProfileService } from '../../cron/profile.ts'
import { REFLECTION_DIARY_ID } from '../../cron/defaults.ts'
import { DiaryMetrics } from '../../cron/reflection-diary-profile.ts'
import type { CronService } from '../../cron/service.ts'
import type { SessionManager } from '../../sessions/session-manager.ts'
import { createStatsHandler } from '../../vfs/stats.ts'
import { ReadTool } from '../../tools/read.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { VirtualFs } from '../../vfs/virtual-fs.ts'
import { memoryProvider } from '../context/memory-provider.ts'
import type { SessionPromptContext } from '../context/builder.ts'
import { MemoryStore } from '../memory.ts'

const now = Date.parse('2026-12-24T12:00:00Z'), day = 86_400_000
const wiki = 'topics/private-page.md', log = 'a'.repeat(64)

test('reflection receipts, active read delay, mixed-origin path signals and independent diary snapshots through VFS', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  new RecallIndex(db)
  let clock = now - 31 * day
  db.prepare('UPDATE learning_signal_start SET at=?').run(clock)
  const signals = new LearningSignals(db, () => clock)
  await withTempWorkspace(async root => {
    const ledger = new LearningLedger(root, 'p')
    ledger.signals = signals
    const states: object[] = []
    function run(age: number, path: string, revision: string, op?: 'created' | 'updated' | 'unchanged', pending = false) {
      const batch = ledger.create('reflector', [], [])
      const sessionId = `private-${states.length}`
      clock = now - age * day - 1000
      const at = new Date(clock).toISOString()
      ledger.bind(batch.id, sessionId)
      ledger.artifact(batch.id, { kind: 'memory', path: `memory/${path}`, revision }, undefined, op)
      if (!age && op === 'created') {
        ledger.artifact(batch.id, { kind: 'memory', path: `memory/${path}`, revision }, undefined, 'unchanged')
        ledger.log(batch.id, { id: log, path: 'memory/events/2026-12-24.jsonl', what: 'private-note', origin: sessionId, when: at, who: 'reflector' })
      }
      if (revision === 'prior' || revision === 'old') {
        ledger.log(batch.id, { id: (age === 8 ? 'b' : 'c').repeat(64), path: `memory/events/${at.slice(0, 10)}.jsonl`,
          what: 'private-note', origin: sessionId, when: at, who: 'reflector' })
      }
      if (!pending) { ledger.propose(batch.id, 'applied', 'private summary'); ledger.complete(batch.id) }
      states.push({ sessionId, projectId: 'p', executionStatus: pending ? 'running' : 'completed', lastActivityAt: at,
        automation: { jobId: 'learning:reflector', runId: sessionId, startedAt: at, config: { source: 'learning' } } })
    }
    run(31, wiki, 'old')
    run(8, wiki, 'prior')
    clock = now - 6 * day
    signals.record('wikiHint', [wiki], 'conversation')
    signals.record('logRead', ['b'.repeat(64)], 'conversation')
    run(8, wiki, 'prior2')
    run(8, 'decisions/automatic-only.md', 'auto')
    run(0, wiki, 'a', 'created')
    run(0, wiki, 'b', 'updated')
    run(0, wiki, 'b', 'unchanged')
    run(0, 'tools/old.md', 'legacy', undefined, true)
    for (const [at, key, source] of [['2026-12-16', wiki, 'active'], ['2026-12-18', wiki, 'active'],
      ['2026-12-19', 'decisions/automatic-only.md', 'automatic'], ['2026-12-24', wiki, 'active']]) {
      db.prepare('INSERT INTO memory_recall_v2 VALUES (?,?,?,1)').run(at, key, source)
    }
    signals.record('wikiHint', [wiki], 'conversation')
    signals.record('wikiHint', ['tools/old.md'], 'excluded')
    signals.record('logBrief', [log], 'conversation')
    signals.record('logRead', [log], 'unknown')
    const sessions = { listHistoryStates: async () => states, getAutomationUsage: async () => ({ trackedSessions: 8 }) } as unknown as SessionManager
    const cron = { listJobs: () => [{ id: REFLECTION_DIARY_ID, schedule: '0 4 * * *' }] } as unknown as CronService
    const metrics = new DiaryMetrics()
    metrics.notesWritten = 4
    const profile = new AutomationProfileService(cron, sessions, 'p', undefined, () => now, id => ledger.outcome(id), {
      reflection: window => ledger.profileReflection(window, true), diary: () => metrics.snapshot('completed'),
    })
    const { read } = createStatsHandler(sessions, () => ({ assertActor() {} }) as never, { projectId: 'p' } as never, profile)
    const ctx = { projectId: 'p', signal: new AbortController().signal } as ExecutionContext
    const raw = await read('automations/learning%3Areflector', ctx)
    assert.doesNotMatch(raw, /private-|automatic-only|tools\/old|aaaaaa/)
    const result = JSON.parse(raw)
    assert.equal(result.diary, undefined)
    const r = result.reflection
    assert.equal(r.memoryReceipts, 4)
    assert.deepEqual(r.writes, { created: 1, updated: 1, unchanged: 1, unknown: 1 })
    assert.deepEqual([r.uniqueTargets, r.revisedTargets, r.repeatedRevisions, r.unanchoredReceipts], [2, 1, 1, 1])
    assert.deepEqual(r.recalledWithin7d, { anchorFromDay: '2026-12-16', anchorUntilDayExclusive: '2026-12-17',
      eligibleTargets: 2, observedTargets: 1, meanFirstReadDays: 2, knownGap: false, hints: { hintedTargets: 1, hintedAndRead: 1 } })
    assert.equal(r.recalledWithin30d.meanFirstReadDays, 23)
    assert.equal(r.wikiPath.both, 1)
    assert.equal(r.wikiPath.neither, 1)
    assert.equal(r.logPath.hintOnly, 1)
    assert.equal(r.logPath.both, 0)
    assert.equal(r.logRecalledWithin7d.meanFirstReadDays, 2)
    assert.equal(r.logRecalledWithin7d.observedTargets, 1)
    assert.equal(r.logRecalledWithin30d.observedTargets, 0)
    const latest = async () => JSON.parse(await read('automations/learning%3Areflector', ctx)).reflection
    clock = now
    signals.failed() // after both windows
    assert.deepEqual((await latest()).recalledWithin7d, r.recalledWithin7d)
    clock = now - 7 * day // first follow-up day
    signals.failed()
    clock = now
    signals.failed()
    ledger.signals = new LearningSignals(db, () => clock)
    const interrupted = await latest()
    assert.equal(interrupted.recalledWithin7d.knownGap, true)
    assert.equal(interrupted.recalledWithin7d.hints, null)
    assert.equal(interrupted.logRecalledWithin7d, null)
    assert.equal(interrupted.logRecalledWithin30d, null)
    const resultDiary = JSON.parse(await read('automations/default%3Areflection-diary-v1/7d', ctx))
    assert.equal(resultDiary.reflection, undefined)
    assert.equal(resultDiary.diary.notesWritten, 4)
    const reopened = new LearningLedger(root, 'p')
    reopened.signals = signals
    const skill = reopened.create('encapsulator', [], [])
    reopened.bind(skill.id, 'private-attempt')
    reopened.artifact(skill.id, { kind: 'skill', path: 'skills/private-skill/SKILL.md', revision: 'a' })
    signals.record('skillHint', ['private-skill'], 'conversation')
    const scope = { selected: new Set(['private-attempt']), lastActivity: new Map(), asOf: now, days: 1 }
    const path = reopened.profileEncapsulation(scope, true, new Set(['private-skill']))!.skillPath!
    assert.equal(path.inPublicCatalogNow, 1)
    assert.equal(path.hintOnly, 1)
    assert.equal(path.partial, true) // today's gap is relevant to this rolling window
    assert.doesNotMatch(JSON.stringify(path), /private-/)
    clock = now + 70 * day
    signals.record('skillHint', ['other'], 'conversation')
    assert.equal(signals.firstDays('skillHint', [['private-skill', '2026-12-23', '2026-12-25']]).get('private-skill'), undefined)
    assert.equal(db.prepare('SELECT count(*) AS n FROM learning_memory_write').get()?.n, 0)
  })
})

test('log signals count only host-selected runtime briefings and complete actively returned lines', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const signals = new RecallIndex(db).signals
  const date = new Date().toISOString().slice(0, 10)
  const path = `memory/events/${date}.jsonl`
  const row = (id: string, text = 'private-note') => JSON.stringify({ id, path, what: text, origin: 'web:chat-fixture' })
  const other = 'b'.repeat(64)
  await withTempWorkspace(async root => {
    await mkdir(join(root, 'memory', 'events'), { recursive: true })
    await mkdir(join(root, 'memory', 'topics'), { recursive: true })
    await writeFile(join(root, path), row(log))
    await writeFile(join(root, 'memory', wiki), 'fixture')
    const provider = memoryProvider(new MemoryStore(root), () => undefined, undefined, (_ctx, paths, ids) => {
      signals.record('wikiHint', paths, 'conversation'); signals.record('logBrief', ids, 'conversation')
    })
    const ctx = { agent: { name: 'general' }, sessionId: 'web:chat-fixture' } as SessionPromptContext
    const lookup = (kind: 'logBrief' | 'logRead' | 'wikiHint', entry: string) => signals.firstDays(kind, [[entry, '2000-01-01', '3000-01-01']]).get(entry)
    await provider.getPromptSection(ctx)
    assert.equal(lookup('wikiHint', wiki), undefined)
    assert.equal(lookup('logBrief', log), undefined)
    await provider.getPromptSection({ ...ctx, runtimePrompt: true })
    assert.equal(lookup('wikiHint', wiki), date)
    assert.equal(lookup('logBrief', log), date)
    const vfs = new VirtualFs()
    vfs.mount('v:memory', 'fixture', () => [row(log), row(other, 'x'.repeat(400000))].join('\n'))
    const tool = new ReadTool(root, vfs, undefined, (_ctx, path, lines) => signals.logPage(path, lines, 'conversation'))
    await tool.execute({ path: `v:${path}`, offset: 1, limit: 2 }, { sessionId: ctx.sessionId, signal: new AbortController().signal } as ExecutionContext)
    assert.equal(lookup('logRead', log), date)
    assert.equal(lookup('logRead', other), undefined)
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM learning_signal_day').all()), /private-|web:chat/)
  })
})

test('signal ranges are indexed in chunks; missing collection survives restart and cancels safely', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const { signals } = new RecallIndex(db)
  const ids = Array.from({ length: 650 }, (_, i) => `topic-${i}`)
  signals.record('skillHint', ids, 'conversation')
  const ranges: [string, string, string][] = ids.map(id => [id, '2000-01-01', '3000-01-01'])
  assert.equal(signals.firstDays('skillHint', ranges).size, 650)
  assert.throws(() => signals.firstDays('skillHint', ranges, AbortSignal.abort()), { name: 'AbortError' })
  signals.failed()
  const reloaded = new RecallIndex(db).signals
  assert.ok(reloaded.incomplete('2000-01-01', '3000-01-01'))
  assert.equal(reloaded.since, signals.since)
})
