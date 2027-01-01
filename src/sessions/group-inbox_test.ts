import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { GroupInbox } from './group-inbox.ts'
import { SessionHistory } from './session-history.ts'
import { physicalSessionId } from './session-identity.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState } from './session-store.ts'

const source = { version: 1, projectId: 'default', connectionId: 'bot', platform: 'qq', conversationId: 'room', kind: 'group' } as const
const state: SessionState = { sessionId: 'channel-inbox:default:bot:qq:room', channelSource: source, segmentIndex: 1, physicalIdVersion: 2 }
const user = (content: string) => ({ role: 'user' as const, content, name: undefined, timestamp: undefined })
const receipt = (id: string) => ({ ...user(id), channel_input_id: id, channel_receipt: true })
const wake = (id: string) => ({ channel_input_admitted: { id, message: user(id) } })

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: cold wake and live cache spill both preserve >2000 unconsumed messages and FIFO`, () => withTempWorkspace(async dir => {
    const store = new Store(dir)
    try {
      await store.init()
      const ids = Array.from({ length: 2105 }, (_, i) => `message-${i}`)
      await store.createSessionLog(physicalSessionId(state, 0), [receipt('prior'), wake('prior'), ...ids.map(receipt)])
      await store.createSessionLog(physicalSessionId(state), [{ summary_context: 'summary' }, receipt('trigger'), receipt('later')])
      const history = new SessionHistory(store, { resolveIdentity: id => id, liveState: () => state,
        activeHistory: () => undefined, listHistoryStates: async () => [state], assertSessionFolder() {} })
      const cold = await history.forActivation(state.sessionId, state, false, false)
      assert.deepEqual(cold.history.map(m => m.content), ['summary'])
      const hot = new GroupInbox()
      for (const id of [...ids, 'trigger', 'later']) hot.observe(id, user(id))
      for (const projection of [cold.groupInbox!, hot]) {
        assert.equal(projection.drained, false)
        const batch = await projection.admitLive('trigger', user('trigger'), [], store, state)
        assert.deepEqual(batch.map(m => m.content), [...ids, 'trigger'])
        assert.deepEqual(projection.before(), [user('later')])
        assert.equal(projection.drained, true)
      }
      await store.appendRawEvents(physicalSessionId(state), [wake('trigger')])
      const restored = await history.getHistory(state.sessionId, { executionOnly: true, maxMessages: 3000 })
      assert.deepEqual(restored.messages.map(m => m.content), ['summary', ...ids, 'trigger', 'later'])
    } finally { store.close() }
  }))
}

test('A drained handoff skips consumed segments, includes racing receipts and never crosses a new binding', async () => {
  const logs = new Map<string, Record<string, unknown>[]>()
  const id = (segment: number) => physicalSessionId(state, segment)
  for (let i = 0; i < 50; i++) logs.set(id(i), [receipt(String(i)), wake(String(i)), user('private')])
  logs.set(id(50), [{ group_previous_drained: true, previous_physical_id: id(49), summary_context: 'secret' }])
  const scans: string[] = []
  const store = {
    readFirstRecord: async (physical: string) => logs.get(physical)?.[0] ?? null,
    async *readSessionLog(physical: string) { scans.push(physical); yield* logs.get(physical)! },
  }
  const projection = new GroupInbox()
  await projection.restorePrevious(store, { ...state, segmentIndex: 50 })
  assert.deepEqual(scans, [id(49)])
  assert.deepEqual(projection.before(), [])
  logs.get(id(49))!.push(receipt('racing'))
  await projection.restorePrevious(store, { ...state, segmentIndex: 50 })
  assert.deepEqual(projection.before(), [user('racing')])
  logs.set(id(51), [{ context_reset: true }])
  const rebound = new GroupInbox()
  await rebound.restorePrevious(store, { ...state, segmentIndex: 51 })
  assert.deepEqual(rebound.before(), [...Array.from({ length: 50 }, (_, i) => user(String(i))), user('racing')])
})

test('Hot overflow reload retries a failed read and retains concurrent arrivals exactly once', async () => {
  const group = new GroupInbox(1)
  const single = { ...state, segmentIndex: 0 }
  group.observe('a', user('a')); group.observe('b', user('b'))
  let fail = true
  const store = {
    readFirstRecord: async () => null,
    async *readSessionLog() {
      yield receipt('a')
      if (fail) throw new Error('unavailable')
      yield receipt('b')
      group.observe('c', user('c'))
      yield receipt('c')
      group.observe('d', user('d'))
    },
  }
  await assert.rejects(group.admitLive('b', user('b'), [], store, single), /unavailable/)
  fail = false
  assert.deepEqual(await group.admitLive('b', user('b'), [], store, single), [user('a'), user('b')])
  assert.deepEqual(group.before(), [user('c'), user('d')])
})

test('SQLite receipt index covers old and duplicate rows, verifies full segment identity and follows deletion', () => withTempWorkspace(async dir => {
  const db = new DatabaseSync(join(dir, 'sessions.db'))
  const legacy = { ...state, physicalIdVersion: undefined }
  try {
    db.exec('CREATE TABLE session_logs (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, data TEXT NOT NULL)')
    const add = db.prepare('INSERT INTO session_logs(session_id,data) VALUES (?,?)')
    add.run(physicalSessionId(legacy), '{')
    for (const s of [legacy, state]) {
      for (let i = 0; i < 2; i++) add.run(physicalSessionId(s), JSON.stringify(receipt('shared')))
      add.run(physicalSessionId(s, 2), JSON.stringify(receipt('future')))
    }
  } finally { db.close() }
  const store = new SqliteSessionStore(dir)
  try {
    for (const s of [legacy, state]) {
      assert.equal(store.hasChannelReceipt(s, 'shared'), true)
      assert.equal(store.hasChannelReceipt(s, 'future'), false)
      assert.equal(store.hasChannelReceipt({ ...s, sessionId: s.sessionId + '2' }, 'shared'), false)
      await store.deleteSessionLog(physicalSessionId(s))
      assert.equal(store.hasChannelReceipt(s, 'shared'), false)
      await store.appendRawEvents(physicalSessionId(s, 0), [receipt('new')])
      assert.equal(store.hasChannelReceipt(s, 'new'), true)
    }
  } finally { store.close() }
}))

const withMedia = { role: 'user' as const, content: [
  { type: 'text' as const, text: '<sender id="a" />' }, { type: 'text' as const, text: 'original caption' },
  { type: 'image_url' as const, image_url: { url: 'data:image/jpeg;base64,AA==' } },
] }
const media = { channel_input_admitted: { id: 'a', silent: true, message: withMedia } }

test('A previous-segment caption enriched after the next trigger arrived does not reappear after handoff', async () => {
  const logs = [[receipt('a')], [receipt('b'), media, wake('b')],
    [{ summary_context: 'compacted', previous_physical_id: physicalSessionId(state, 1), group_previous_drained: true }]]
  const rows = (id: string) => logs[Number(id.split('-').at(-1))]
  const group = new GroupInbox()
  await group.restorePrevious({ readFirstRecord: async id => rows(id)[0], async *readSessionLog(id) { yield* rows(id) } }, { ...state, segmentIndex: 2 })
  assert.deepEqual(group.before(), [])
})

test('A late attachment overlapping a reload is supplemental exactly once, never a second caption', async () => {
  const group = new GroupInbox(1)
  group.observe('b', user('b')); group.observe('c', user('c'))
  const store = { readFirstRecord: async () => null, async *readSessionLog() {
    yield* [receipt('a'), wake('a'), receipt('b'), receipt('c')]
    group.observe('a', withMedia, true)
    yield media
  } }
  await group.admitLive('c', user('c'), [], store, { ...state, segmentIndex: 0 })
  const result = JSON.stringify(group.before())
  assert.doesNotMatch(result, /original caption/)
  assert.equal(result.match(/base64/g)?.length, 1)
})

test('Provider window preserves tools and the live request, discloses omitted background and leaves the original projection intact', () => {
  const group = new GroupInbox()
  for (let i = 0; i < 200; i++) group.replay(receipt('line-' + i))
  group.replay(receipt('wake'))
  const messages = [...group.replay(wake('wake')), { role: 'assistant' as const, content: null, tool_calls: [
    { type: 'function' as const, id: 'call', function: { name: 'read', arguments: '{}' } },
  ] }, { role: 'tool' as const, content: 'result', tool_call_id: 'call' }]
  const view = group.modelWindow(messages, 500, 100)
  assert.ok(view.length < 40)
  assert.match(String(view[0].content), /remain in session history/)
  assert.deepEqual(view.slice(-4), messages.slice(-4))
  assert.equal(messages.length, 203)
  assert.equal(group.modelWindow(messages, 10000), messages)
})
