// Run from a checkout: pnpm exec node --import tsx scripts/benchmark-display-history.ts [rows]
// Synthetic display reads. No gateway, provider, archive, renderer, network or live Project.
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { readLogicalConversationHistory } from '../src/sessions/conversation-history.ts'
import { SessionHistory } from '../src/sessions/session-history.ts'
import { physicalSessionId } from '../src/sessions/session-identity.ts'
import type { SessionManager } from '../src/sessions/session-manager.ts'
import { JsonlSessionStore } from '../src/sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../src/sessions/session-store-sqlite.ts'
import type { SessionState } from '../src/sessions/session-store.ts'
import { withTempWorkspace } from '../src/testing/workspace.ts'

const n = Number(process.argv[2] ?? 10_000)
assert(Number.isSafeInteger(n) && n >= 520 && n <= 1_000_000, 'expected 520..1000000 rows')
const state: SessionState = { sessionId: 'web:fixture', projectId: 'fixture', physicalIdVersion: 2, segmentIndex: 0 }
const id = physicalSessionId(state)
const message = (i: number) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i}: ` + '消息 abcdefghijklmnop '.repeat(14) })
for (const Store of [SqliteSessionStore, JsonlSessionStore]) await withTempWorkspace(async dir => {
  const store = new Store(dir)
  try {
    await store.init()
    for (let offset = 0; offset < n; offset += 500) {
      await store.appendRawEvents(id, Array.from({ length: Math.min(n - offset, 500) }, (_, i) => message(i + offset)))
    }
    const reader = () => {
      const history = new SessionHistory(store, { projectId: 'fixture', resolveIdentity: v => v, liveState: () => state,
        activeHistory: () => undefined, listHistoryStates: async () => [state], assertSessionFolder() {} })
      const sessions = { getHistory: history.getHistory.bind(history), readSessionState: history.readSessionState.bind(history),
        getCommandResults: history.getCommandResults.bind(history) } as unknown as SessionManager
      return async (from?: number) => {
        const query = new URLSearchParams({ historyWindow: 'recent', historyPhysicalId: id })
        if (from !== undefined) query.set('historyFrom', String(from))
        const page = await readLogicalConversationHistory(sessions, state.sessionId, query, { shallow: true })
        assert.equal(page.data?.total, n)
        assert.equal(page.data.historyStart, from ?? n - 120)
        assert.equal(page.data.messages[0].content, message(from ?? n - 120).content)
        assert.equal(page.data.messages.at(-1)!.content, message(n - 1).content)
      }
    }
    const read = reader()
    const before = performance.now()
    const probe = setImmediate().then(() => performance.now() - before)
    await read()
    const firstMs = performance.now() - before
    const firstImmediateMs = await probe
    const samples = []
    for (let i = -5; i < 31; i++) {
      const start = performance.now()
      await read()
      if (i >= 0) samples.push(performance.now() - start)
    }
    samples.sort((a, b) => a - b)
    // Instrument separately; a generator wrapper adds time of its own.
    const raw = store.readSessionLog.bind(store)
    let scanned = 0
    store.readSessionLog = async function* (...args) {
      for await (const record of raw(...args)) { scanned++; yield record }
    }
    await read()
    const warmRows = scanned
    scanned = 0
    for (let step = 1; step <= 10; step++) await read(n - 120 - step * 40)
    const tenPrepends = scanned
    scanned = 0
    await reader()()
    const firstRows = scanned
    console.log(JSON.stringify({ store: Store.name, n, firstRows, warmRows, tenPrepends, firstMs, firstImmediateMs,
      warmMedianMs: samples[15], warmP95Ms: samples[29] }))
  } finally { store.close() }
})
