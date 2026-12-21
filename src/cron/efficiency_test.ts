import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { AutomationEfficiencyIndex, observeLearning } from './efficiency.ts'
import { ReadTool } from '../tools/read.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import type { LearningRuntime } from '../agent/learning/pipelines.ts'

const reflection = 'learning:reflector', skills = 'learning:encapsulator'

test('actual virtual pagination: stable line overlap, changed content, new coordinates, retries and cross-stage reads', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let time = 1000
  const index = new AutomationEfficiencyIndex(db, () => time)
  const vfs = new VirtualFs()
  let content = 'a\n例\nc\nc'
  vfs.mount('v:memory', 'fixture', () => content)
  const tool = new ReadTool('.', vfs, (...args) => index.page(...args))
  const read = (sessionId: string, offset: number, limit: number, flag = '') => tool.execute({ path: 'v:memory/private', offset, limit, flag },
    { sessionId, signal: new AbortController().signal } as ExecutionContext)
  await read('unrelated', 1, 2)
  const first = index.begin(reflection, 'poll')
  first.admit('secret')
  await read('secret', 1, 2)
  await read('secret', 2, 3, 'n')
  content = 'a\nb\nc\nc'
  await read('secret', 2, 1)
  first.finish('completed', { segments: 1, messages: 3, selectedMessages: 2, overviewBytes: 42, durationMs: 12 })
  const retry = index.begin(reflection, 'manual')
  retry.admit('retry', true)
  await read('retry', 2, 1)
  retry.finish('partial')
  time++
  const downstream = index.begin(skills, 'poll')
  downstream.admit('downstream')
  await read('downstream', 2, 1)
  downstream.onStall('repeated')
  downstream.finish('completed')
  const profile = index.summary(reflection, 1000, time)!
  assert.deepEqual(profile.reads, { pages: 4, bytes: 11, unseenBytes: 7, withinRunBytes: 3, priorRunBytes: 1, crossPipelineBytes: 0, clippedPages: 0 })
  assert.deepEqual(profile.triggers, { poll: 1, manual: 1 })
  assert.equal(profile.retries, 1)
  assert.equal(profile.scans.overviewBytes, 42)
  assert.equal(index.summary(skills, 1000, time)?.checks, 0)
  assert.equal(index.summary(skills, 1000, time + 1)?.reads.crossPipelineBytes, 1)
  const restart = new AutomationEfficiencyIndex(db, () => time)
  assert.equal(restart.summary(skills, 999, time + 1)?.partial, true)
  assert.equal(restart.summary(skills, 1000, time + 1)?.stalls.repeated, 1)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM automation_check').all()), /secret|private|例/)
  assert.equal(restart.summary('any', 0, time), undefined)
})

test('empty checks, no progress and storage failure cannot replay a private run', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const index = new AutomationEfficiencyIndex(db, () => 200)
  let calls = 0
  const runtime = { run: async () => { calls++; return false } } as unknown as LearningRuntime
  const run = () => observeLearning(index, runtime, ['reflector', new AbortController().signal])
  assert.equal(await run(), false)
  assert.equal(index.summary(reflection, 0, 300)?.stops.empty, 1)
  const organizer = index.begin('system:work-organizer', 'delta')
  organizer.admit('private'); organizer.onStall('failed'); organizer.finish('unfinished', undefined, 2)
  const stats = index.summary('system:work-organizer', 0, 300)!
  assert.equal(stats.staleTopics, 2)
  assert.equal(stats.stalls.failed, 1)
  db.exec('DROP TABLE automation_check')
  assert.equal(await run(), false)
  assert.equal(calls, 2)
  assert.equal(index.summary(reflection, 0, 300), undefined)
})

test('bounded termination labels never persist exception details or hide failures', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const index = new AutomationEfficiencyIndex(db, () => 200)
  for (const error of [new Error('missing_receipt: private'), new DOMException('private', 'TimeoutError'), new Error('private')]) {
    const runtime = { run: async () => { throw error } } as unknown as LearningRuntime
    await assert.rejects(observeLearning(index, runtime, ['encapsulator', new AbortController().signal]), value => value === error)
  }
  assert.deepEqual(index.summary(skills, 0, 300)?.stops, { missing_receipt: 1, timeout: 1, failed: 1 })
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM automation_check').all()), /private/)
})

test('scan costs separate idle checks, fresh admissions and retries without fabricating old hint samples', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let time = 1000
  const index = new AutomationEfficiencyIndex(db, () => time)
  const scan = { segments: 1, messages: 100, durationMs: 2, selectedMessages: 4, overviewBytes: 20 }
  const first = index.begin(reflection, 'poll')
  first.admit('private')
  index.page('private', 'v:memory/example', 0, ['中文'], false)
  first.finish('partial', scan)
  assert.equal(index.summary(reflection, 0, time + 1)?.scanHints, undefined)
  time++
  const retry = index.begin(reflection, 'poll')
  retry.admit('retry', true)
  index.page('retry', 'v:memory/example', 0, ['中文'], false)
  retry.finish('partial', { ...scan, cacheHits: 2, rechecks: 3 })
  index.begin(reflection, 'poll').finish('empty', { ...scan, messages: 0, segments: 0, selectedMessages: 0, overviewBytes: 0, cacheHits: 20, rechecks: 0 })
  index.begin(reflection, 'poll').finish('failed', scan)
  const restored = new AutomationEfficiencyIndex(db, () => time)
  const stats = restored.summary(reflection, 0, time + 1)!
  assert.equal(stats.scans.count, 4)
  assert.equal(stats.scans.messages, 300)
  assert.deepEqual(stats.scanHints, { since: new Date(time).toISOString(), count: 2, cacheHits: 22, rechecks: 3 })
  const parts = stats.scansByKind!
  assert.equal(parts.fresh.priorRunBytes, 0)
  assert.equal(parts.fresh.readBytes, 6)
  assert.equal(parts.retry.priorRunBytes, 6)
  assert.equal(parts.retry.selectedMessages, 4)
  assert.equal(parts.empty.count, 1)
  assert.equal(parts.empty.messages, 0)
  assert.equal(parts.other.messages, 100)
  assert.equal(index.summary(skills, 0, time + 1)?.scansByKind, undefined)
  assert.equal(index.summary(reflection, 0, time)?.scanHints, undefined)
  assert.equal(index.summary(reflection, time, time + 1)?.scansByKind?.fresh.count, 0)
  time += 32 * 86400000
  restored.begin(reflection, 'poll').finish('empty')
  assert.equal(db.prepare('SELECT count(*) AS n FROM automation_scan_hints').get()!.n, 0)
})
