import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ConversationLogRead } from './conversation-log.ts'
import { readConversationHistory, readLogicalConversationHistory } from './conversation-history.ts'
import { SessionHistory } from './session-history.ts'
import { physicalSessionId } from './session-identity.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState, SessionStore } from './session-store.ts'
import type { SessionManager } from './session-manager.ts'
import { readTokenUsage } from './usage.ts'

const sessionId = 'web:chat-test'
const state: SessionState = { sessionId, segmentIndex: 0, physicalIdVersion: 2, projectId: 'p' }
const id = physicalSessionId(state)
const text = (i: number) => ({ role: 'user', content: `消息 ${i} 🌳` })
const receipt = { id: 'help', command: '/help', output: 'original', timestamp: '2026-02-01T00:00:00.000Z', failed: false }
const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 }
const start = { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }],
  responseContext: { version: 1, turnId: 't', responseId: 'a', source: { kind: 'user' }, userInvolved: true } }
const result = { role: 'tool', tool_call_id: 'a', content: 'result' }
const finish = { role: 'assistant', content: 'done', usage, provider_state: 'private',
  responseContext: { version: 1, turnId: 't', responseId: 'b', source: { kind: 'session', sessionId: 'other' }, userInvolved: false } }

function facade(store: Pick<SessionStore, 'readSessionLog' | 'readFirstRecord' | 'displayLogVersion'>, active = false) {
  const history = new SessionHistory(store, { projectId: 'p', liveState: () => state, resolveIdentity: v => v,
    listHistoryStates: async () => [state], activeHistory: () => active ? [{ role: 'user', content: 'active' }] : undefined,
    assertSessionFolder() {} })
  return { getSessionState: () => state, getHistory: history.getHistory.bind(history), readSessionState: history.readSessionState.bind(history),
    getCommandResults: history.getCommandResults.bind(history) } as unknown as SessionManager
}

for (const Store of [SqliteSessionStore, JsonlSessionStore]) {
  test(`${Store.name}: pinned and recent ranges match full projections across append, history controls, usage and tool boundaries`, () => withTempWorkspace(async root => {
    const store = new Store(root)
    try {
      await store.init()
      const rows: Record<string, unknown>[] = [ { summary_context: 'summary' }, { event: 'command_result', receipt },
        { type: 'model_usage', id: 'tracked', sessionId, usage }, { role: 'assistant', content: 'past', usage },
        { role: 'system', content: 'not displayed' }, { decision_input: {} }, { ...text(-1), channel_history_duplicate_of: 'old' } ]
      for (let i = 0; i < 2000; i++) {
        if (i % 200 === 127) rows.push(start, result, finish)
        else rows.push(text(i))
      }
      await store.createSessionLog(id, rows)
      const full = facade({ readSessionLog: store.readSessionLog.bind(store), readFirstRecord: store.readFirstRecord.bind(store) })
      const fast = facade(store)
      let scanned = 0
      const read = store.readSessionLog.bind(store)
      store.readSessionLog = async function* (...args) {
        for await (const row of read(...args)) { scanned++; yield row }
      }
      const compare = async (from?: number, physical = id, manager = fast, reference = full) => {
        const query = new URLSearchParams({ historyWindow: 'recent', historyPhysicalId: physical })
        if (from !== undefined) query.set('historyFrom', String(from))
        const page = async (reader: SessionManager) => {
          const log = new ConversationLogRead(id, true)
          const view = await readLogicalConversationHistory(reader, sessionId, query, { shallow: true }, log)
          const context = { physicalId: id, usedTokens: null, records: log.usageFor(id) }
          const totals = await readTokenUsage(store, state, context)
          return { view, totals, used: context.usedTokens }
        }
        scanned = 0
        const a = await page(manager), b = await page(reference)
        assert.deepEqual(a, b)
        assert.ok(!JSON.stringify(a).includes('private'))
        return a.view.data!
      }
      const first = await compare()
      assert.equal(scanned, rows.length)
      first.commandResults[0]!.output = 'mutated response'
      const again = await compare()
      assert.equal(again.commandResults[0].output, 'original')
      assert.ok(scanned <= 190, `${scanned} records for 120 visible messages`)
      await store.appendRawEvents(id, [text(2000), { event: 'command_result', receipt: { ...receipt, output: 'new' } },
        { type: 'model_usage', id: 'tracked', sessionId, usage }, { type: 'model_usage', id: 'next', sessionId, usage }])
      assert.equal((await compare()).commandResults[0].output, 'new')
      assert.ok(scanned < 200, `${scanned} records after append`)
      for (const from of [1800, 1748, 1747, 1200, 130, 1, 0, 2023, 9000]) await compare(from)
      await compare(1, 'old-segment')
      const query = new URLSearchParams({ historyWindow: 'recent' })
      for (const active of [false, true]) {
        const reader = facade(store, active)
        const direct = () => readConversationHistory(reader, 'web', 'chat-test', query)
        const cold = await direct()
        scanned = 0
        const warm = await direct()
        assert.deepEqual(warm, cold)
        assert.equal(warm.data!.history.length, active ? 1 : 120)
        assert.ok(scanned < 200)
      }
      await store.appendRawEvents(id, [start])
      await compare() // ambiguous duplicate call ID: full raw sanitizer still owns the result
      await store.appendRawEvents(id, [{ event: 'command_result', receipt: null }])
      await assert.rejects(compare(), /Invalid persisted command receipt/)
      await store.deleteSessionLog(id)
      await store.createSessionLog(id, [text(3)])
      assert.deepEqual((await compare()).messages.map(m => m.content), [text(3).content])
    } finally { store.close() }
  }))
}

test('A cursor invalidated during a range read discards prefix evidence and retries the canonical log', async () => {
  let version = 1
  const store = {
    async displayLogVersion() { return { stamp: String(version), lineage: String(version) } },
    async readFirstRecord() { return null },
    async *readSessionLog(_id: string, options?: import('./session-store.ts').SessionLogReadOptions) {
      if (options?.after) version++
      const rows = version === 1 ? [{ event: 'command_result', receipt }, ...Array.from({ length: 400 }, (_, i) => text(i))] : [text(-2)]
      for (let i = options?.after ?? 0; i < rows.length; i++) { options?.position?.(i + 1); yield rows[i] }
    },
  }
  const reader = facade(store)
  const read = () => readConversationHistory(reader, 'web', 'chat-test', new URLSearchParams({ historyWindow: 'recent' }))
  assert.equal((await read()).data!.historyStart, 280)
  const result = (await read()).data!
  assert.equal(result.historyStart, 0)
  assert.deepEqual(result.commandResults, [])
  assert.deepEqual(result.history.map(m => m.content), [text(-2).content])
})

test('Cold read retries on archive publication or replacement instead of returning a partial page', async () => {
  for (const archived of [true, false]) {
    let changed = false
    const store = {
      async readFirstRecord() { return null },
      async displayLogVersion() { return archived && changed ? undefined : { lineage: String(changed), stamp: String(changed) } },
      async *readSessionLog(_id: string, options?: import('./session-store.ts').SessionLogReadOptions) {
        if (changed) { yield text(999); return }
        options?.position?.(1)
        yield { event: 'command_result', receipt }
        for (let i = 0; i < 256; i++) { options?.position?.(i + 2); yield text(i) }
        changed = true
      },
    }
    const actual = await readConversationHistory(facade(store), 'web', 'chat-test', new URLSearchParams({ historyWindow: 'recent' }))
    assert.deepEqual(actual.data!.history.map(row => row.content), [text(999).content])
    assert.deepEqual(actual.data!.commandResults, [])
  }
})

test('Window reads pin the physical ID before a same-object compaction', async () => {
  const live = { ...state }
  const manager = {
    async readSessionState() { return live },
    async getHistory() { live.segmentIndex++; return { messages: [text(7)], total: 1 } },
    async getCommandResults() { return [] },
  } as unknown as SessionManager
  const response = await readLogicalConversationHistory(manager, sessionId, new URLSearchParams({ historyWindow: 'recent' }), { shallow: true })
  assert.equal(response.error, 'history_conflict')
})

test('Long tool chains carry user participation across safe cuts; concurrent opens share no mutable responses', () => withTempWorkspace(async dir => {
  const store = new SqliteSessionStore(dir)
  try {
    const rows: Record<string, unknown>[] = [{ event: 'command_result', receipt }]
    for (let i = 0; i < 400; i++) {
      const key = `call-${i}`
      rows.push({ ...start, responseContext: i === 0 ? start.responseContext : finish.responseContext,
        tool_calls: [{ ...start.tool_calls[0], id: key }] }, { ...result, tool_call_id: key })
    }
    rows.push(finish)
    await store.createSessionLog(id, rows)
    const reader = facade(store)
    const read = store.readSessionLog.bind(store)
    const visits: number[] = []
    store.readSessionLog = async function* (...args) {
      const index = visits.push(0) - 1
      for await (const row of read(...args)) { visits[index]++; yield row }
    }
    const open = () => readConversationHistory(reader, 'web', 'chat-test', new URLSearchParams({ historyWindow: 'recent' }))
    const pages = await Promise.all([open(), open(), open()])
    assert.deepEqual(pages[1], pages[0])
    assert.deepEqual(pages[2], pages[0])
    assert.notEqual(pages[1].data!.commandResults[0], pages[0].data!.commandResults[0])
    assert.equal(visits.filter(n => n === rows.length).length, 1)
    assert.ok(visits.slice(1).every(n => n <= 185))
    const page = pages[0].data!
    assert.equal(page.history[0].role, 'assistant')
    assert.equal(page.historyStart, 680)
    assert.equal(page.history.length, 121)
    assert.ok(page.history.filter(m => m.role === 'assistant').every(m => m.responseContext?.userInvolved))
  } finally { store.close() }
}))
