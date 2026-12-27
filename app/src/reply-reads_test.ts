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

test('phone resume flushes the newest unsent receipt without an online event or a new message', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let resume!: () => void
  const sent: string[] = []
  const reads = createReplyReads(memoryStorage())
  const disconnect = reads.connect('https://main.test', async (_url, init) => {
    sent.push(JSON.parse(String(init!.body)).readThrough)
    assert.equal(init!.keepalive, true)
    if (sent.length === 1) throw Error('suspended')
    return Response.json({ readThrough: sent.at(-1) })
  }, { observeConnection(flush) { resume = flush; return () => {} } })
  const key = reads.unread(session).get(times[0]!)!
  reads.mark(key, times[0]!)
  reads.mark(key, times[1]!)
  resume()
  assert.deepEqual(sent, [times[1]], 'pagehide starts delivery synchronously')
  await new Promise<void>(done => setImmediate(done))
  resume()
  await new Promise<void>(done => setImmediate(done))
  assert.deepEqual(sent, [times[1], times[1]])
  disconnect()
  resume()
  t.mock.timers.tick(60000)
  assert.equal(sent.length, 2)
})

test('transient workspace or grant failures retry, but permanent denial is not retried forever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const status of [409, 401, 403]) {
    let count = 0
    const sync = createReplySync('https://main.test', async () => {
      count++
      if (status === 409 && count === 2) return Response.json({ readThrough: times[0] })
      return Response.json({ error: status === 409 ? 'folder_unavailable' : 'denied' }, { status })
    })
    sync.enqueue(session, times[0]!)
    for (const delay of [150, 1001, 3000]) {
      t.mock.timers.tick(delay)
      await new Promise<void>(done => setImmediate(done))
    }
    assert.equal(count, status === 403 ? 1 : 2)
    assert.equal(sync.through(sessionKey(session)), status === 409 ? Date.parse(times[0]!) : undefined)
    sync.dispose()
  }
})

test('local receipts migrate to one logical Main and do not cross pairings, even with identical histories', async t => {
  const legacy = 'shadow.reply-reads.v1:' + sessionKey(session)
  const values = new Map([[legacy, JSON.stringify([times[0], new Date(999).toISOString()])]])
  const storage = () => ({ getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } })
  const reads = createReplyReads(storage)
  const sent: string[] = []
  const request: typeof fetch = async (url, init) => {
    sent.push(String(url))
    return Response.json(JSON.parse(String(init!.body)))
  }
  const first = reads.connect('http://127.0.0.1:4001', request, { scope: 'iroh:first' })
  const pending = reads.unread(session)
  assert.deepEqual([...pending.keys()], times.slice(1))
  reads.mark(pending.get(times[1]!)!, times[1]!)
  first() // App unmounted before the coalescing timer ran.
  const second = reads.connect('http://127.0.0.1:4001', request, { scope: 'iroh:second' })
  assert.equal(reads.unread(session).size, 3)
  second()
  const restarted = createReplyReads(storage)
  t.after(restarted.connect('http://127.0.0.1:4002', request, { scope: 'iroh:first' }))
  assert.deepEqual([...restarted.unread(session).keys()], times.slice(2))
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.deepEqual(sent, ['http://127.0.0.1:4002/projects/a/api/sessions/web%3Achat-a/read-through'])
})

test('one published run syncs independently of its siblings, including a timeout with no final reply', async t => {
  const rows = parseSessionSummary({ sessions: ['completed', 'cancelled'].map((executionStatus, i) => ({
    sessionId: `cron:${i}`, mode: 'task', executionStatus, finalReplyTimes: i ? [] : times,
    automation: { jobId: 'daily', runId: String(i), name: 'Daily', contextMode: 'fresh', startedAt: times[0],
      attentionAt: times[2], ...(i ? { attentionFailure: 'timeout' } : {}), config: { source: 'cron', schedule: 'daily' } },
  })) }, 'a')
  const [success, failure] = rows
  const desktop = createReplyReads(memoryStorage())
  const phone = createReplyReads(memoryStorage())
  const sent = Promise.withResolvers<string>()
  t.after(desktop.connect('https://main.test', async (url, init) => {
    sent.resolve(String(url))
    return Response.json(JSON.parse(String(init!.body)))
  }))
  assert.deepEqual([...desktop.unread(success).keys()], [times[2]])
  const failed = desktop.unreadAutomationResult(failure)!
  desktop.mark(failed.key, failed.time)
  assert.equal(await sent.promise, 'https://main.test/projects/a/api/sessions/cron%3A1/read-through')
  assert.equal(phone.unreadAutomationResult({ ...failure!, readThrough: failed.time }), undefined)
  assert.ok(phone.unreadAutomationResult(success))
  assert.equal(phone.unread({ ...success!, readThrough: times[2] }).size, 0)
})

test('resume racing a suspended POST still retries immediately and leaves one grant refresh attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const first = Promise.withResolvers<Response>()
  let attempts = 0
  const sync = createReplySync('https://main.test', async () => {
    if (++attempts === 1) return first.promise
    if (attempts === 2) return new Response(null, { status: 401 })
    return Response.json({ readThrough: times[1] })
  })
  t.after(sync.dispose)
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await new Promise<void>(done => setImmediate(done)) }
  sync.enqueue(session, times[1]!)
  await tick(150)
  sync.flush()
  first.reject(Error('suspended'))
  await tick(0)
  await tick(1)
  assert.equal(attempts, 2)
  await tick(2100)
  assert.equal(sync.through(sessionKey(session)), Date.parse(times[1]!))
})

test('rerendering after a rejected receipt does not restart the retry loop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let attempts = 0
  const reads = createReplyReads(memoryStorage())
  t.after(reads.connect('https://main.test', async () => { attempts++; return new Response(null, { status: 403 }) }))
  const key = reads.unread(session).get(times[0]!)!
  reads.mark(key, times[0]!)
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(200)
    await new Promise<void>(done => setImmediate(done))
    assert.equal(reads.unread(session).size, 2)
  }
  assert.equal(attempts, 1)
  reads.mark(key, times[1]!)
  t.mock.timers.tick(200)
  assert.equal(attempts, 2)
})
