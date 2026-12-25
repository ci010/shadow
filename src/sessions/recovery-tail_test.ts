import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { prepareSessionRecovery } from './recovery.ts'
import { physicalSessionId } from './session-identity.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState, SessionStore } from './session-store.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: recovery uses a complete trailing batch or falls back to the whole log`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const reads = t.mock.method(store, 'readSessionLog')
      const user = { role: 'user', content: [{ type: 'text', text: '<sender id="u" name="User" chat="direct" />' }] }
      const huge = '大'.repeat(60_000)
      const calls = { role: 'assistant', tool_calls: [{ id: 'a' }, { id: 'b' }] }
      const result = { role: 'tool', tool_call_id: 'a', content: 'ok' }
      try {
        for (const [key, tail, expectedReads] of [
          ['bounded', [{ role: 'tool', content: huge }, user, calls, result], 0],
          ['prior-audience', [user, { role: 'tool', content: huge }, { role: 'user', name: '__work_realignment__' }, calls, result], 1],
          ['large-result', [user, calls, { ...result, content: huge }], 1],
          ['missing-boundary', [user, calls, result, ...Array.from({ length: 100 }, () => ({ metadata: huge.slice(0, 1500) }))], 1],
        ] as const) {
          const state: SessionState = { sessionId: `web:${key}`, segmentIndex: 0, mode: 'session', executionStatus: 'running' }
          await store.createSessionLog(physicalSessionId(state), [...tail])
          reads.mock.resetCalls()
          await prepareSessionRecovery(store, state)
          assert.equal(reads.mock.callCount(), expectedReads, key)
          assert.equal(state.recovery?.pendingToolCalls, 1, key)
          assert.equal(state.recovery?.userInvolved, true, key)
          assert.equal(state.executionStatus, 'cancelled', key)
          await store.appendRawEvents(physicalSessionId(state), [{ role: 'assistant', content: 'Done' }])
          await prepareSessionRecovery(store, state)
          assert.equal(state.recovery, undefined)
          assert.equal(state.executionStatus, 'completed')
        }
      } finally { store.close?.() }
    })
  })
}
