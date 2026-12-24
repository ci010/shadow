import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalFeedback, attentionHistory, attentionSubmission, feedbackKey, startJourney, stopJourney, summarize } from './attention-feedback.ts'

const base = 'https://example.test/'
const project = 'a', session = 'web:chat-private'
function fixture() {
  const memory = new Map<string, string>()
  let clock = 86400000 * 100
  const storage = () => ({ getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => { memory.set(k, v) }, removeItem: (k: string) => { memory.delete(k) } })
  const make = (id = project) => new LocalFeedback(feedbackKey(base, id), storage, () => clock)
  return { make, memory, advance(ms: number) { clock += ms } }
}

test('explicit votes do not opt in to analytics; undo, change, separate source, expire and clear', () => {
  const { make, memory, advance } = fixture()
  const store = make()
  store.record('recent', 'seen', session)
  store.correct('pin')
  assert.equal(memory.size, 0)
  store.rate('suggestions', session, 'down')
  store.rate('recent', session, 'up')
  assert.equal(make().data.enabled, false)
  assert.equal(store.vote('recent', session), 'up')
  store.rate('recent', session, 'down')
  assert.deepEqual(summarize(make().data).recent, { up: 0, down: 1, seen: 0, opened: 0, resumed: 0 })
  store.rate('recent', session, 'down')
  assert.equal(store.vote('recent', session), undefined)
  assert.equal(summarize(make().data).recent.down, 0)
  assert.equal(summarize(make().data).suggestions.down, 1)
  assert.equal(summarize(make('b').data).suggestions.down, 0)
  assert.ok(!JSON.stringify([...memory]).includes(session))
  advance(6 * 86400000)
  assert.equal(summarize(make().data).suggestions.down, 1)
  advance(86400000)
  assert.equal(summarize(make().data).suggestions.down, 0)
  store.clear()
  assert.equal(memory.size, 0)
})

test('passive counts have per-item exposure cooldown, recheck consent on write and reject corrupted storage', () => {
  const { make, memory, advance } = fixture()
  const store = make()
  store.setEnabled(true)
  store.record('recent', 'seen', session)
  store.record('recent', 'seen', session)
  store.record('recent', 'seen', 'other')
  advance(1800000)
  store.record('recent', 'seen', session)
  store.correct('hide')
  assert.equal(summarize(store.data).recent.seen, 3)
  assert.equal(summarize(store.data).hide, 1)
  make().setEnabled(false)
  store.record('recent', 'opened', session)
  assert.equal(summarize(make().data).recent.opened, 0)
  memory.set(store.key, '{"days":{"100":{"seen":"yes"}}}')
  assert.equal(make().failed, true)
  assert.equal(make().data.enabled, false)
  store.clear()
  assert.equal(store.data.enabled, false)
  assert.equal(store.failed, false)
  const blocked = new LocalFeedback('blocked', () => { throw Error('denied') })
  blocked.rate('recent', session, 'up')
  assert.equal(blocked.failed, true)
  assert.equal(blocked.vote('recent', session), undefined)
})

test('refreshing other windows’ totals preserves vote toggles and cooldown; stale totals cannot enable counting', async () => {
  const { make, memory } = fixture()
  const first = make(), second = make()
  await first.setEnabled(true)
  await first.rate('suggestions', 'topic', 'up')
  first.record('recent', 'seen', session)
  await second.rate('recent', 'chat', 'down')
  first.refresh()
  assert.equal(first.vote('suggestions', 'topic'), 'up')
  first.record('recent', 'seen', session)
  assert.equal(summarize(first.data).recent.seen, 1)
  const counters = memory.get(first.key)!
  await second.clear()
  memory.set(first.key, counters)
  first.record('recent', 'opened', session)
  assert.equal(make().data.enabled, false)
  assert.equal(summarize(make().data).recent.opened, 0)
})

test('resume requires both this local submission and its own persisted user row, once, in either order', t => {
  t.after(stopJourney)
  let count = 0
  const enter = () => startJourney(base, project, session, () => count++)
  const history = [{ role: 'user', requestId: 'request' }]
  enter()
  assert.equal(attentionSubmission(base, 'b', session), undefined)
  assert.equal(attentionSubmission('https://other.test', project, session), undefined)
  assert.equal(attentionSubmission(base, project, 'other'), undefined)
  const send = attentionSubmission(base + 'projects/a/', project, session)!
  send('request')
  attentionHistory(base, project, session, [{ role: 'assistant', requestId: 'request' }, { role: 'user', requestId: 'elsewhere' }])
  attentionHistory(base, 'b', session, history)
  assert.equal(count, 0)
  attentionHistory(base, project, session, history)
  attentionHistory(base, project, session, history)
  assert.equal(count, 1)
  enter()
  const pending = attentionSubmission(base, project, session)!
  attentionHistory(base, project, session, history)
  send('request')
  assert.equal(count, 1)
  pending('request')
  assert.equal(count, 2)
  enter()
  const old = attentionSubmission(base, project, session)!
  stopJourney()
  old('request')
  attentionHistory(base, project, session, history)
  assert.equal(count, 2)
})
