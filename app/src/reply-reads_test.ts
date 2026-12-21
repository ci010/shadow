import assert from 'node:assert/strict'
import test from 'node:test'
import { computed } from 'vue'
import { createReplyReads } from './reply-reads.ts'
import { createReplySync } from './reply-read-sync.ts'
import { sessionKey } from './api-url.ts'
import { parseSessionSummary } from './session-summary-snapshot.ts'

const times = [1, 2, 3].map(i => new Date(i).toISOString())
const session = { sessionId: 'web:chat-a', projectId: 'a', finalReplyTimes: times }

test('progress persists across reloads and stays scoped to a project and session', () => {
  const values = new Map<string, string>()
  const storage = () => ({ getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) } })
  const first = createReplyReads(storage)
  const second = createReplyReads(storage)
  const key = first.unread(session).get(times[2]!)!
  assert.equal(second.unread(session).size, 3)
  first.mark(key, times[2]!)
  first.mark(key, times[2]!)
  second.invalidate(key)
  assert.equal(second.unread(session).size, 0)
  second.mark(key, times[0]!)
  const restored = createReplyReads(storage)
  assert.equal(restored.unread(session).size, 0)
  assert.equal(restored.unread({ ...session, projectId: 'b' }).size, 3)
  assert.equal(restored.unread({ ...session, sessionId: 'web:chat-b' }).size, 3)
})

test('legacy and malformed summaries produce no badge; blocked storage still allows in-memory reads', () => {
  const reads = createReplyReads(() => { throw Error('blocked') })
  for (const finalReplyTimes of [undefined, [123], ['invalid'], Array(101).fill(times[0])]) {
    const [row] = parseSessionSummary({ sessions: [{ ...session, finalReplyTimes }] }, 'a')
    assert.equal(reads.unread(row).size, 0)
  }
  for (const [time, key] of reads.unread(session)) reads.mark(key, time)
  assert.equal(reads.unread(session).size, 0)
})

test('reading backwards never drops a newer card when the summary window advances', () => {
  const reads = createReplyReads(() => { throw Error('blocked') })
  const window = Array.from({ length: 101 }, (_, i) => new Date(i).toISOString())
  const first = reads.unread({ ...session, finalReplyTimes: window.slice(0, 100) })
  for (const [time, key] of [...first].reverse()) reads.mark(key, time)
  const next = { ...session, finalReplyTimes: window.slice(1) }
  for (const [time, key] of reads.unread(next)) reads.mark(key, time)
  assert.equal(reads.unread(next).size, 0)
})

test('a deadline has a result receipt without a final answer, unlike a manual cancellation', () => {
  const reads = createReplyReads(() => { throw Error('blocked') })
  const at = times[2]!
  const automation = { jobId: 'daily', runId: 'one', name: 'Daily', contextMode: 'fresh', startedAt: times[0],
    attentionAt: at, config: { source: 'cron', schedule: 'every 1h' } }
  const [manual, timeout] = parseSessionSummary({ sessions: [
    { sessionId: 'cron:a', mode: 'task', executionStatus: 'cancelled', automation },
    { sessionId: 'cron:b', mode: 'task', executionStatus: 'cancelled', automation: { ...automation, runId: 'two', attentionFailure: 'timeout' } },
  ] }, 'a')
  assert.equal(reads.unreadAutomationResult(manual), undefined)
  assert.equal(reads.unread(timeout).size, 0)
  const receipt = reads.unreadAutomationResult(timeout)!
  assert.equal(receipt.time, at)
  reads.mark(receipt.key, at)
  assert.equal(reads.unreadAutomationResult(timeout), undefined)
})

function memoryStorage(initial: string[] = []) {
  let value = JSON.stringify(initial)
  return () => ({ getItem: () => value, setItem: (_key: string, next: string) => { value = next } })
}

test('Child reading through 20 then 28 clears the corresponding prefix on Main, not a concurrent reply', async t => {
  const all = Array.from({ length: 29 }, (_, i) => new Date(i + 1).toISOString())
  const chat = { ...session, finalReplyTimes: all.slice(0, 28) }
  const child = createReplyReads(memoryStorage())
  const main = createReplyReads(memoryStorage())
  const sent: string[] = []
  const arrived = Promise.withResolvers<void>()
  t.after(child.connect('https://main.test/base/', async (url, init) => {
    sent.push(String(url), init!.method!, JSON.parse(String(init!.body)).readThrough)
    arrived.resolve()
    return Response.json({ readThrough: sent[2] })
  }))
  const key = child.unread(chat).get(all[19]!)!
  child.mark(key, all[19]!)
  assert.equal(child.unread(chat).size, 8)
  child.mark(key, all[27]!)
  child.mark(key, all[0]!)
  assert.equal(child.unread(chat).size, 0)
  await arrived.promise
  assert.deepEqual(sent, ['https://main.test/base/projects/a/api/sessions/web%3Achat-a/read-through', 'POST', all[27]])
  const summary = (readThrough: unknown) => parseSessionSummary({ sessions: [{ ...chat, finalReplyTimes: all, readThrough }] }, 'a')[0]
  assert.equal(main.unread(summary('invalid')).size, 29)
  assert.equal(main.unread(summary(all[19])).size, 9)
  assert.deepEqual([...main.unread(summary(sent[2])).keys()], all.slice(-1))
})

test('only valid indexed v1 receipts migrate; stale summaries cannot rewind a confirmed position', async t => {
  const reads = createReplyReads(memoryStorage([times[1]!, new Date(999).toISOString()]))
  const received = Promise.withResolvers<string>()
  t.after(reads.connect('https://main.test', async (_url, init) => {
    received.resolve(JSON.parse(String(init!.body)).readThrough)
    return Response.json({ readThrough: times[1] })
  }))
  assert.deepEqual([...reads.unread(session).keys()], [times[2]])
  assert.equal(await received.promise, times[1])
  assert.equal(reads.unread({ ...session, readThrough: times[2] }).size, 0)
  assert.equal(reads.unread(session).size, 0)
})

test('offline retry keeps only the newest in-flight successor and stops after acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const sent: string[] = []
  const first = Promise.withResolvers<Response>()
  const sync = createReplySync('https://main.test', async (_url, init) => {
    sent.push(JSON.parse(String(init!.body)).readThrough)
    if (sent.length === 1) return first.promise
    if (sent.length === 2) throw Error('offline')
    return Response.json({ readThrough: sent.at(-1) })
  })
  t.after(sync.dispose)
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await new Promise<void>(done => setImmediate(done)) }
  sync.enqueue(session, times[0]!)
  await tick(150)
  sync.enqueue(session, times[2]!)
  await tick(200)
  assert.deepEqual(sent, times.slice(0, 1))
  first.resolve(Response.json({ readThrough: times[0] }))
  await tick(0)
  await tick(1)
  assert.deepEqual(sent, [times[0], times[2]])
  await tick(500)
  assert.equal(sent.length, 2)
  sync.flush()
  await tick(1)
  assert.equal(sync.through(sessionKey(session)), Date.parse(times[2]!))
  sync.enqueue(session, times[1]!)
  await tick(60000)
  assert.deepEqual(sent, [times[0], times[2], times[2]])
})

test('a stale window reacts to a newer Main acknowledgement without waiting for another summary', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const reads = createReplyReads(memoryStorage())
  t.after(reads.connect('https://main.test', async () => Response.json({ readThrough: times[2] })))
  const badge = computed(() => reads.unread(session).size)
  reads.mark(reads.unread(session).get(times[0]!)!, times[0]!)
  assert.equal(badge.value, 2)
  t.mock.timers.tick(150)
  await new Promise<void>(done => setImmediate(done))
  assert.equal(badge.value, 0)
})
