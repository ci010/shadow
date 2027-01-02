import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionCatalog, sessionSummary } from './session-catalog.ts'
import { SessionHistory } from './session-history.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionState } from './session-store.ts'

function state(sessionId: string, segmentIndex = 0): SessionState {
  return { sessionId, projectId: 'p', physicalIdVersion: 2, segmentIndex }
}

function fixture() {
  const live = new Map<string, SessionState>(), archived = new Map<string, SessionState>()
  const logs = new Map<string, Record<string, unknown>[]>()
  const reads: string[] = [], checked: string[] = []
  const history = new SessionHistory({
    async *readSessionLog(id) { reads.push(id); yield* logs.get(id) ?? [] },
    readFirstRecord: async id => logs.get(id)?.[0] ?? null,
    readArchivedState: async id => archived.get(id) ?? null,
    isConversationArchived: async id => archived.has(id),
  }, {
    projectId: 'p', resolveIdentity: id => id, liveState: id => live.get(id) ?? null,
    activeHistory: () => undefined, listHistoryStates: async () => [...live.values(), ...archived.values()],
    assertSessionFolder: row => { checked.push(row.sessionId) },
  })
  return { history, live, archived, logs, reads, checked }
}

test('physical history validates the full segment identity and bounds before reading a log', async () => {
  for (const physicalIdVersion of [undefined, 2] as const) {
    const { history, live, archived, reads, logs } = fixture()
    const row = { ...state('web:chat-x-42', 12), physicalIdVersion }
    const other = { ...state('web:other'), projectId: 'other' }
    live.set(row.sessionId, row)
    archived.set(other.sessionId, other)
    const selected = physicalSessionId(row, 10)
    logs.set(selected, [{ role: 'user', content: 'ten' }])
    for (const physicalId of [physicalSessionId(other), physicalSessionId(row, 13), `${selected}x`, `${selected.slice(0, -2)}010`]) {
      await assert.rejects(history.getHistory(row.sessionId, { physicalId }), /does not belong/)
    }
    await assert.rejects(history.getHistory('unknown', { physicalId: physicalSessionId(other) }), /does not belong/)
    assert.deepEqual(reads, [])
    assert.equal((await history.getHistory(row.sessionId, { physicalId: selected })).messages[0]?.content, 'ten')
    assert.deepEqual(reads, [selected])
  }
})

test('cold history checks ancestor folders without inserting anything into live sessions', async () => {
  const { history, live, archived, checked } = fixture()
  const parent = state('web:parent'), child = { ...state('virtual:child'), parentSessionId: parent.sessionId }
  archived.set(parent.sessionId, parent)
  archived.set(child.sessionId, child)
  assert.equal(await history.readConversationArchive(child.sessionId), child)
  assert.deepEqual(checked, [child.sessionId, parent.sessionId])
  assert.equal(live.size, 0)
})

test('display filters unfinished tool calls; continuation preserves the raw batch and fork offset', async () => {
  const { history, live, logs } = fixture()
  const parent = state('web:parent')
  const child = { ...state('web:child'), parent: { id: parent.sessionId, physicalId: physicalSessionId(parent), index: 1 } }
  live.set(child.sessionId, child)
  logs.set(physicalSessionId(parent), [
    { role: 'user', content: 'first' }, { input_request: {} }, { role: 'assistant', content: 'second' }, { role: 'user', content: 'after fork' },
  ])
  logs.set(physicalSessionId(child), [{ role: 'assistant', content: null, tool_calls: [{ id: 'unfinished' }] }])
  const display = await history.getHistory(child.sessionId)
  assert.deepEqual(display.messages.map(row => row.content), ['first', 'second'])
  const resumed = await history.forActivation(child.sessionId, child, true, false)
  assert.equal(resumed.history.length, 3)
  assert.equal(resumed.history.at(-1)?.tool_calls?.[0]?.id, 'unfinished')
})

test('a partial parallel batch never leaves a stray result in display; recovery retains the raw partial batch', async t => {
  const { history, live, logs } = fixture()
  const session = state('web:partial')
  live.set(session.sessionId, session)
  const log = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'complete' }] },
    { role: 'tool', tool_call_id: 'complete', content: 'keep' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'private-done' }, { id: 'private-pending' }] },
    { role: 'tool', tool_call_id: 'private-done', content: 'partial' },
  ]
  logs.set(physicalSessionId(session), log)
  const warn = t.mock.method(console, 'warn', () => {})
  const display = await history.getHistory(session.sessionId)
  assert.deepEqual(display.messages.map(row => row.content), [null, 'keep'])
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0]!.arguments), /private/)
  const resumed = await history.forActivation(session.sessionId, session, true, false)
  assert.equal(resumed.history.length, 4)
  assert.equal(resumed.history.at(-1)?.tool_call_id, 'private-done')
})

test('catalog merges all archive pages, prefers live children, and isolates summary arrays', async () => {
  const child = { ...state('child'), parentSessionId: 'parent', finalReplyTimes: ['first'] }
  const archive = Array.from({ length: 1000 }, (_, i) => state(`old-${i}`))
  const offsets: number[] = []
  const catalog = new SessionCatalog('p', { queryArchivedStates: async query => {
    assert.equal(query?.projectId, 'p')
    assert.equal(query?.parentId, 'parent')
    offsets.push(query?.offset ?? -1)
    return query?.offset ? [state('child'), state('last')] : archive
  } }, () => [child])
  const rows = await catalog.historyChildren('parent')
  assert.deepEqual(offsets, [0, 1000])
  assert.equal(rows.length, 1002)
  assert.equal(rows[0], child)
  assert.equal(rows.at(-1)?.sessionId, 'last')
  sessionSummary(child).finalReplyTimes?.push('second')
  assert.deepEqual(child.finalReplyTimes, ['first'])
  await assert.rejects(catalog.querySessionHistoryStates({ projectId: 'wrong' }), /project mismatch/)
})
