import assert from 'node:assert/strict'
import test from 'node:test'
import { entriesFor, entryKey, groupEntries, preferenceKey, parseChoices, sectionFor } from './attention-brief.ts'
import type { SidebarSession } from './folders-sidebar.ts'
import type { AttentionBrief, BriefItem } from '../../src/projects/attention-brief.ts'

const project = { id: 'p', name: 'Project' }
const at = '2026-02-01T12:00:00.000Z'
const now = Date.parse(at) + 60_000
const chat: SidebarSession = { sessionId: 'web:chat-a', projectId: 'p', label: 'Recent', isDirectChat: true,
  isCurrent: false, depth: 0, lastUserMessageAt: at, parentSessionId: null }
const topic: BriefItem = { id: 'topic:a', kind: 'topic', state: 'reported_complete', title: 'Report', markdown: 'Details',
  at, version: 'one', sessionIds: [chat.sessionId] }
const brief = (...items: BriefItem[]): AttentionBrief => ({ projectId: project.id, items, partial: false })

test('newer human input remains visible alongside a previously read note or stale multi-chat summary', () => {
  const old = { ...topic, kind: 'work' as const, id: 'work:old', at: '2026-01-01T00:00:00.000Z' }
  for (const item of [old, { ...topic, stale: true, sessionIds: [chat.sessionId, 'web:chat-b'] }]) {
    const rows = entriesFor(project, brief(item), [chat], now)
    const ranked = groupEntries(rows, new Map([[rows[0].key, { seen: 'one' }]]), now)
    assert.deepEqual(ranked.get('current')?.map(row => row.id), ['chat:' + chat.sessionId])
    assert.equal(ranked.get('earlier')?.[0].id, item.id)
  }
})

test('fresh classification deduplicates chats but never redirects an existing follow-up', () => {
  const key = entryKey(project.id, 'chat:' + chat.sessionId)
  assert.equal(entriesFor(project, brief(topic), [chat], now).length, 1)
  const kept = entriesFor(project, brief(topic), [chat], now, id => id === key)
  assert.deepEqual(kept.map(row => row.kind), ['topic', 'chat'])
  assert.equal(kept[1].key, key)
  assert.equal(kept[1].destinations[0].id, chat.sessionId)
  assert.equal(entriesFor(project, brief(topic), [{ ...chat, projectId: 'q' }], now, () => true).length, 0)
  assert.equal(entriesFor({ ...project, id: 'q' }, brief(topic), [chat], now).length, 0)
  assert.equal(entriesFor(project, brief(), [{ ...chat, mode: 'task' }], now).length, 0)
})

test('review state is versioned, local to host and project, and cannot dismiss a pending reply', () => {
  const [row] = entriesFor(project, brief(topic), [chat], now)
  const choice = parseChoices(JSON.stringify([[row.id, { seen: 'one', following: true }]])).get(row.id)!
  assert.equal(sectionFor(row, choice, now), 'earlier')
  assert.equal(sectionFor({ ...row, version: 'two' }, choice, now), 'updates')
  assert.equal(sectionFor(row, { until: now + 1 }, now), 'later')
  assert.equal(sectionFor({ ...row, kind: 'request' }, { ...choice, until: now + 1 }, now), 'needs')
  assert.notEqual(preferenceKey('https://example.org', 'q'), preferenceKey('https://example.org', 'p'))
  assert.notEqual(preferenceKey('https://example.net', 'p'), preferenceKey('https://example.org', 'p'))
  assert.throws(() => parseChoices('[["topic:a",{"text":"must not persist"}]]'))
})

test('a newer session projection suppresses a stale Home passage before the next briefing', () => {
  const item = { ...topic, homeMarkdown: 'Authored @chat[1]' }
  assert.equal(entriesFor(project, brief(item), [chat], now)[0].homeMarkdown, item.homeMarkdown)
  const next = entriesFor(project, brief(item), [{ ...chat, lastUserMessageAt: new Date(now).toISOString() }], now)
  assert.equal(next[0].homeMarkdown, undefined)
  assert.equal(next[0].stale, true)
  assert.equal(next[1].kind, 'chat')
  const missing = { ...item, sessionIds: [chat.sessionId, 'gone'] }
  assert.deepEqual(entriesFor(project, brief(missing), [chat], now).map(row => row.kind), ['chat'])
})
