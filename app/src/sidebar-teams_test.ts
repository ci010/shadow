import assert from 'node:assert/strict'
import test from 'node:test'
import { groupFolderSessions, recentSidebarSessions, sortSidebarChats, visibleSessions } from './folders-sidebar.ts'
import { parseSessionSummary } from './session-summary-snapshot.ts'
import { activeSubagentsByOwner } from './subagent-executions.ts'
import { childConversationTarget } from './conversation-split.ts'
import { parseSessionDetails } from './session-details.ts'

test('teams stay together across the recency cap without changing task ownership or historical peers', () => {
  const root = 'web:chat-root', member = 'web:chat-member', leaf = 'web:chat-leaf'
  const source = parseSessionSummary({ sessions: [
    { sessionId: root },
    { sessionId: member, mode: 'session', teamParentSessionId: root, createdBySessionId: root },
    { sessionId: leaf, mode: 'session', teamParentSessionId: member, createdBySessionId: root },
    { sessionId: 'task', mode: 'task', parentSessionId: member, executionStatus: 'running' },
    ...Array.from({ length: 12 }, (_, i) => ({ sessionId: `web:chat-peer${i}`, createdBySessionId: root,
      mode: 'session', lastActivityAt: new Date(2026, 0, i + 1).toISOString() })),
  ] }, 'project')
  const rows = groupFolderSessions([], source, { activeSessionId: leaf }).unified
  assert.equal(rows.length, 12)
  assert.equal(rows.filter(row => !row.depth).length, 10)
  assert.ok(!rows.some(row => row.sessionId === 'task'))
  assert.deepEqual(activeSubagentsByOwner(source, {}).get(member)?.map(row => row.sessionId), ['task'])
  const sorted = sortSidebarChats(rows, new Map(), 'time', new Map([[leaf, Date.UTC(2027, 0, 1)]]))
  assert.deepEqual(sorted.slice(0, 3).map(row => [row.sessionId, row.depth]), [[root, 0], [member, 1], [leaf, 2]])
  assert.deepEqual(recentSidebarSessions(rows, leaf, 1).map(row => row.sessionId), [root, member, leaf])
  assert.equal(visibleSessions(sorted, new Set([member])).length, 11)
  assert.equal(visibleSessions(sorted, new Set([root])).length, 10)
  assert.equal(childConversationTarget(source, leaf, member), null)
})

test('absent parents and cycles keep a visible, expandable root', () => {
  const a = 'web:chat-a', b = 'web:chat-b', c = 'web:chat-c'
  const rows = groupFolderSessions([], parseSessionSummary({ sessions: [
    { sessionId: a, mode: 'session', teamParentSessionId: b },
    { sessionId: b, mode: 'session', teamParentSessionId: a },
    { sessionId: c, mode: 'session', teamParentSessionId: 'missing' },
  ] })).unified
  assert.equal(rows.length, 3)
  assert.deepEqual(visibleSessions(rows, new Set([a, b, c])).map(row => row.sessionId), [c, a])
  assert.throws(() => parseSessionSummary({ sessions: [{ sessionId: a, teamParentSessionId: 3 }] }))
})

test('team parent is validated on the details wire independently of creator', () => {
  const sessionId = 'web:chat-member'
  const details = { sessionId, name: null, workdir: { kind: 'local', displayPath: null },
    usage: null, usageScope: 'session', context: { usedTokens: null, windowTokens: null },
    createdBySessionId: 'web:chat-creator', teamParentSessionId: 'web:chat-coordinator' }
  assert.equal(parseSessionDetails(details, sessionId).teamParentSessionId, 'web:chat-coordinator')
  assert.throws(() => parseSessionDetails({ ...details, teamParentSessionId: ' ' }, sessionId))
})
