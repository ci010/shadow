import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { JsonlSessionStore } from '../../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../../sessions/session-store-sqlite.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { fakeSessions } from './test-fixtures.ts'
import { LearningRuntime } from './pipelines.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: warm sweeps use stamps, append with unchanged state is detected, hard expiry still parses`, async t => withTempWorkspace(async home => {
    const store = new Store(join(home, 'sessions'))
    await store.init()
    try {
      const state = { sessionId: 'web:fixture', segmentIndex: 3, total: 50 }
      const f = fakeSessions(home, [state]), runtime = new LearningRuntime(f.sessions, 'a')
      const physical = (index: number) => physicalSessionId(f.records.get(state.sessionId)!, index)
      const event = { role: 'user', content: 'fixture' }
      for (let i = 0; i <= 3; i++) await store.createSessionLog(physical(i), Array(50).fill(event))
      f.sessions.learningLogStamp = async (_session, segment) => store.liveLogStamp(physical(segment))
      const original = f.sessions.getHistory.bind(f.sessions)
      let calls = 0
      f.sessions.getHistory = async (id, query) => {
        calls++
        state.total = await store.countSessionLog(query!.physicalId!)
        return original(id, query)
      }
      const signal = new AbortController().signal
      let clock = 0, selected = 0, parsed = 0
      t.mock.method(performance, 'now', () => clock)
      for (let i = 0; i < 48; i++) {
        clock = i * 1800000
        const ranges = await runtime.sources(signal, true)
        selected += runtime.lastSourceScan!.selectedMessages
        parsed += runtime.lastSourceScan!.messages
        if (i) assert.deepEqual(ranges, [])
        else {
          const batch = runtime.ledger.create('reflector', ranges, [])
          runtime.ledger.bind(batch.id, 'attempt')
          runtime.ledger.propose(batch.id, 'no_change', 'Reviewed')
          runtime.ledger.complete(batch.id)
        }
      }
      assert.deepEqual({ calls, selected, parsed }, { calls: 4, selected: 200, parsed: 200 })
      clock = 24 * 3600000
      assert.deepEqual(await runtime.sources(signal, true), [])
      assert.equal(calls, 8)
      await store.appendRawEvents(physical(3), [event])
      clock += 1800000
      assert.deepEqual((await runtime.sources(signal, true)).map(r => [r.segmentIndex, r.offset, r.end]), [[3, 50, 51]])
      assert.equal(calls, 9)
      assert.equal(runtime.lastSourceScan!.cacheHits, 3)
      assert.equal(runtime.lastSourceScan!.rechecks, 1)
    } finally { store.close?.() }
  }))
}

test('a failed selection reports the segments already parsed without claiming selected work', async () => withTempWorkspace(async home => {
  const f = fakeSessions(home, [{ sessionId: 'web:fixture', segmentIndex: 1, total: 5 }])
  const runtime = new LearningRuntime(f.sessions, 'a')
  const get = f.sessions.getHistory.bind(f.sessions)
  let calls = 0
  f.sessions.getHistory = async (id, query) => {
    if (++calls === 2) throw new Error('unavailable')
    return get(id, query)
  }
  await assert.rejects(runtime.run('reflector', new AbortController().signal), /unavailable/)
  assert.equal(runtime.lastSourceScan?.messages, 5)
  assert.equal(runtime.lastSourceScan?.selectedMessages, 0)
  assert.equal(f.started.length, 0)
}))
