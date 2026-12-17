import assert from 'node:assert/strict'
import test from 'node:test'
import { createReplyReads } from './reply-reads.ts'
import { parseSessionSummary } from './session-summary-snapshot.ts'

const times = [1, 2, 3].map(i => new Date(i).toISOString())
const session = { sessionId: 'web:chat-a', projectId: 'a', finalReplyTimes: times }

test('read receipts are per card, persist across reloads and stay scoped to a project and session', () => {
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
  assert.deepEqual([...second.unread(session).keys()], times.slice(0, 2))
  second.mark(key, times[0]!)
  const restored = createReplyReads(storage)
  assert.deepEqual([...restored.unread(session).keys()], [times[1]])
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
