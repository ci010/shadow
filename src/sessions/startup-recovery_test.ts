import assert from 'node:assert/strict'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { withTempWorkspace } from '../testing/workspace.ts'
import { physicalSessionId } from './session-identity.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState, SessionStore } from './session-store.ts'
import { recoverStartupSessions } from './startup-recovery.ts'

const states = (length: number) => Array.from({ length }, (_, i): SessionState => ({
  sessionId: `private:${i}`, mode: 'session', segmentIndex: 0, executionStatus: 'running',
}))
const user = { role: 'user', content: [{ type: 'text', text: '<sender id="u" name="User" chat="direct" />' }] }

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: ordered startup recovery persists audience and full-log fallback once`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      try {
        const input = states(6)
        input[0].recovery = { id: 'prior', reason: 'failed', userInvolved: false }
        for (const [i, state] of input.entries()) {
          await store.saveState(state.sessionId, state)
          await store.createSessionLog(physicalSessionId(state), [user,
            ...(i === 1 ? Array(1025).fill({ metadata: true }) : []),
            { role: 'assistant', tool_calls: i === 2 ? [] : [{ id: 'call' }] },
          ])
        }
        const writes = t.mock.method(store, 'saveState')
        const full = t.mock.method(store, 'readSessionLog')
        await recoverStartupSessions(store, input, () => true)
        assert.equal(full.mock.callCount(), 1)
        assert.deepEqual(writes.mock.calls.map(c => c.arguments[0]), input.map(s => s.sessionId))
        const saved = await store.listAllStates()
        assert.deepEqual(saved['private:0'].recovery, { id: 'prior', reason: 'failed', userInvolved: false, pendingToolCalls: 1 })
        assert.equal(saved['private:1'].recovery?.userInvolved, true)
        assert.equal(saved['private:2'].executionStatus, 'completed')
        assert.equal(saved['private:5'].recovery?.pendingToolCalls, 1)
        await recoverStartupSessions(store, Object.values(saved), () => true)
        assert.equal(writes.mock.callCount(), input.length)
      } finally { store.close?.() }
    })
  })
}

for (const failWrite of [true, false]) {
  test(`prefetch drains one bounded batch and respects ${failWrite ? 'write' : 'read'} error order`, async () => {
    const input = states(9)
    const writes: string[] = []
    let reads = 0, active = 0, peak = 0
    const store = {
      async readRecoveryTail() {
        const i = reads++
        peak = Math.max(peak, ++active)
        if (i !== 3) await setImmediate()
        active--
        if (i >= 2) throw Error(`read ${i}`)
        return { rows: [user] }
      },
      async saveState(id: string) {
        writes.push(id)
        if (failWrite) throw Error('write')
      },
    } as unknown as SessionStore
    await assert.rejects(recoverStartupSessions(store, input, () => true), failWrite ? /write/ : /read 2/)
    assert.equal(active, 0)
    assert.equal(peak, 4)
    assert.equal(reads, 4)
    assert.deepEqual(writes, failWrite ? ['private:0'] : ['private:0', 'private:1'])
    assert.equal(input[writes.length].recovery, undefined)
  })
}

test('slow recovery emits one fixed aggregate even on failure and clears its timer', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.method(performance, 'eventLoopUtilization', () => ({ active: now, idle: 0, utilization: 1 }))
  const log = t.mock.method(console, 'info', () => {})
  const clear = t.mock.method(globalThis, 'clearInterval')
  const store = {
    async readRecoveryTail() { now += 199; return undefined },
    async *readSessionLog() { yield user },
    async saveState() { now++; throw Error('private error') },
  } as unknown as SessionStore
  await recoverStartupSessions(store, [], () => true)
  assert.equal(log.mock.callCount(), 0)
  await assert.rejects(recoverStartupSessions(store, states(1), () => true), /private error/)
  assert.equal(clear.mock.callCount(), 2)
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [['[session-recovery] ' + JSON.stringify({
    completed: false, durationMs: 200, maxLoopDelayMs: 190, loopActiveMs: 200, tailReads: 1, tailHits: 0, tailRows: 0,
    maxTailMs: 199, batchReadMs: 199, fullReads: 1, fullRows: 1, writes: 1, writeMs: 1,
  })]])
})

test('discards prefetched tails if activity or availability changed during an earlier write', async () => {
  const input = states(3)
  const writes: string[] = []
  let busy = false
  const store = {
    async readRecoveryTail() { return { rows: [user] } },
    async saveState(id: string) {
      writes.push(id)
      input[1].segmentIndex++
      busy = true
    },
  } as unknown as SessionStore
  await recoverStartupSessions(store, input, state => state !== input[2] || !busy)
  assert.deepEqual(writes, ['private:0'])
  assert.equal(input[1].recovery, undefined)
  assert.equal(input[2].recovery, undefined)
})
