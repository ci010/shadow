import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseSessionSummary } from './session-summary-snapshot.ts'
import { attentionChatRow, automationShortcuts, isAttentionChat, projectUnreadCount, localFocus, rankAttention, resumeChats } from './sidebar-attention.ts'
import type { SidebarSession } from './folders-sidebar.ts'

const time = (day: number, hour = 12) => Date.UTC(2026, 0, day, hour)
const member = (sessionId: string, day: number, days = 1, hour = 10) => ({
  sessionId, at: new Date(time(day, hour)).toISOString(), days,
})
const group = (id: string, ...members: ReturnType<typeof member>[]) => ({ id, title: id, purpose: `${id} purpose`, members })
const project = (directions: ReturnType<typeof group>[], projectId = 'p') => ({
  projectId, directions, eligible: new Set(directions.flatMap(d => d.members.map(m => m.sessionId))),
})
const key = (id: string) => JSON.stringify(['p', id])

test('local pins use live project members only; even empty legacy groups can be unpinned', () => {
  const chats = new Map([['p', new Map([['live', { label: 'Chat' }]])]])
  const saved = { name: 'Saved', ids: ['removed', 'live', 'live'] }
  const items = localFocus(chats, new Map([
    [key('group'), { pinned: true, saved }],
    [key('legacy'), { pinned: true, title: 'Alias' }],
    [key('empty'), { pinned: true, saved: { name: 'Empty', ids: ['removed'] } }],
    [key('chat:removed'), { pinned: true }],
    [key('chat:live'), { pinned: true, hidden: true }],
    [key('rename-only'), { title: 'Not pinned' }],
    [JSON.stringify(['other', 'group']), { pinned: true, saved }],
  ]))
  assert.deepEqual(items.map(item => [item.title, item.sessionIds, item.hidden]), [
    ['Saved', ['live'], false], ['Alias', [], false], ['Empty', [], false], ['Chat', ['live'], true],
  ])
  assert.deepEqual(saved.ids, ['removed', 'live', 'live'])
})

test('only eligible human evidence as of now counts, even for explicit preferences', () => {
  const p = project([
    group('future', member('later', 2, 2, 13)),
    group('filtered', member('excluded', 2, 2), member('once', 2), member('once', 2)),
    group('invalid', { sessionId: 'invalid', at: 'invalid', days: 4 }),
  ])
  p.eligible.delete('excluded')
  const prefs = new Map([[key('future'), { pinned: true }], [key('missing'), { pinned: true }]])
  assert.deepEqual(rankAttention([p], prefs, time(2)), [])
  assert.deepEqual(rankAttention([p], prefs, time(2, 13)).map(d => d.id), ['future'])
})

test('pin and hide override fading; hide wins, restore and rename stay project-local', () => {
  const old = group('old', member('shared', 1))
  const p = project([old, group('ongoing', member('shared', 30, 5), member('other', 30, 2))])
  const q = project([group('old', member('shared', 30, 3))], 'q')
  const pref = { pinned: true, hidden: true, title: '  Custom  ' }
  const prefs = new Map([[key('old'), pref]])
  const hidden = rankAttention([q, p], prefs, time(30))
  assert.deepEqual(hidden.map(d => [d.title, d.sessionIds]), [
    ['ongoing', ['other', 'shared']], ['old', ['shared']], ['Custom', ['shared']],
  ])
  assert.equal(hidden.at(-1)?.hidden, true)
  pref.hidden = false
  const restored = rankAttention([p, q], prefs, time(30))
  assert.deepEqual(restored[0], {
    key: key('old'), projectId: 'p', id: 'old', purpose: 'old purpose', title: 'Custom',
    sessionIds: ['shared'], pinned: true, hidden: false,
  })
  assert.deepEqual(restored.slice(1).map(d => d.sessionIds), [['shared'], ['other']])
})

test('overlap cannot qualify a singleton; ties ignore hour and input order; pins are extra', () => {
  const shared = member('shared', 5, 3)
  const overlap = project([group('first', shared, member('r', 5, 4)), group('second', shared, member('once', 5))])
  assert.deepEqual(rankAttention([overlap], new Map(), time(5)).map(d => d.id), ['first'])
  const directions = ['e', 'd', 'c', 'b', 'a'].map((id, i) => group(id, member(id, 5, 2, 11 - i)))
  directions.push(group('overlap', member('a', 5, 2), member('single', 5)), group('pin', member('p', 1)))
  const prefs = new Map([[key('pin'), { pinned: true }]])
  const result = rankAttention([project(directions)], prefs, time(5))
  assert.deepEqual(result.map(d => d.id), ['pin', 'overlap', 'b', 'c', 'd'])
  assert.deepEqual(rankAttention([project(directions.reverse())], prefs, time(5, 23)), result)
})

test('multi-session evidence overtakes a fading repeat; dormant work can return', () => {
  const ids = (day: number, last: number) => rankAttention([project([
    group('repeat', member('r', last, 4)), group('broad', member('x', day), member('y', day)),
  ])], new Map(), time(day)).map(d => d.id)
  assert.deepEqual(ids(5, 4), ['repeat', 'broad'])
  assert.deepEqual(ids(20, 4), ['broad', 'repeat'])
  assert.deepEqual(ids(25, 4), ['broad'])
  assert.deepEqual(ids(26, 26), ['repeat', 'broad'])
})

test('prefix replay: next-day direction recall and list churn vs four most recent', t => {
  // Labels are evaluated only after both lists have been frozen. Never derive
  // current day counts or latest timestamps from the full synthetic trace.
  const activity = (day: number) => [
    'daily', day % 2 ? 'odd' : 'even', ...(day % 3 ? [] : ['periodic']),
    ...(day >= 14 && day <= 23 ? ['sprint'] : []),
    ...Array.from({ length: 1 + day % 4 }, (_, i) => `noise-${day}-${i}`),
  ]
  const history = new Map<string, ReturnType<typeof member>>()
  const metric = () => ({ hits: 0, replacements: 0, previous: [] as string[] })
  const ranked = metric()
  const recent = metric()
  let targets = 0
  for (let day = 1; day <= 30; day++) {
    activity(day).forEach((id, hour) => history.set(id, member(id, day, (history.get(id)?.days ?? 0) + 1, hour)))
    if (day < 6) continue // warm up both methods
    const p = project([...history.values()].map(m => group(m.sessionId, m)))
    const picks = rankAttention([p], new Map(), time(day)).map(d => d.id)
    const baseline = [...history.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 4).map(m => m.sessionId)
    const returning = activity(day + 1).filter(id => history.has(id))
    targets += returning.length
    function record(stats: ReturnType<typeof metric>, ids: string[]) {
      stats.hits += returning.filter(id => ids.includes(id)).length
      stats.replacements += stats.previous.filter(id => !ids.includes(id)).length
      stats.previous = ids
    }
    record(ranked, picks)
    record(recent, baseline)
  }
  t.diagnostic(JSON.stringify({ targets, ranked, recent }))
  assert.ok(ranked.hits >= 0.8 * targets)
  assert.ok(recent.hits > 0 && ranked.hits > recent.hits)
  assert.ok(ranked.replacements < recent.replacements)
})

test('resume uses only recent user turns, not agent churn or a history of repeated visits', () => {
  const chats = [1, 3, 7, 6, 9, 8, 10, 11].map(day => ({ projectId: 'p', sessionId: String(day),
    lastUserMessageAt: new Date(time(day)).toISOString(), lastActivityAt: new Date(time(20 - day)).toISOString() }))
  assert.deepEqual(resumeChats(chats, time(10)).map(c => c.sessionId), ['10', '9', '8', '7'])
  assert.deepEqual(resumeChats(chats, time(10), 10).map(c => c.sessionId), ['10', '9', '8', '7', '6'])
  assert.deepEqual(resumeChats([{ projectId: 'p', sessionId: 'legacy' }], time(10)), [])
})

test('all unread conversations lead across projects, then recent user turns fill vacant slots', () => {
  const unread = [1, 4, 3, 2, 5].map(day => ({ projectId: day % 2 ? 'a' : 'b', sessionId: String(day),
    latestUnreadAt: new Date(time(day)).toISOString() }))
  const recent = [8, 10, 9, 7].map(day => ({ projectId: 'a', sessionId: String(day),
    lastUserMessageAt: new Date(time(day)).toISOString() }))
  const ids = (n: number) => resumeChats([...recent, ...unread.slice(0, n)], time(10)).map(row => row.sessionId)
  assert.deepEqual(ids(5), ['5', '4', '3', '2', '1'])
  assert.deepEqual(ids(2), ['4', '1', '10', '9'])
  assert.deepEqual(ids(0), ['10', '9', '8', '7'])
})

test('automation shortcuts count unread runs per project and job without joining focus or ordinary chat receipts', () => {
  const at = (day: number) => new Date(time(day)).toISOString()
  function run(day: number, jobId = 'daily', projectId = 'p'): SidebarSession {
    return { projectId, sessionId: `cron:${day}`, mode: 'task', executionStatus: 'completed', label: 'Run', isCurrent: false, isDirectChat: false,
      depth: 0, parentSessionId: null, finalReplyTimes: [at(8), at(9)], automation: {
        jobId, name: `Report ${day}`, runId: String(day), startedAt: at(day), attentionAt: at(day),
        contextMode: 'fresh', config: { source: 'cron', schedule: 'daily' },
      } }
  }
  const silent = run(7)
  delete silent.automation!.attentionAt
  const rows = [run(1), run(5), run(2), run(3, 'other'), run(4, 'daily', 'q'), silent,
    { ...run(6), parentSessionId: 'cron:5' }]
  assert.equal(rows.some(row => isAttentionChat(row, 'p')), false)
  const shortcuts = automationShortcuts(rows, 'p')
  assert.deepEqual(shortcuts.map(row => [row.jobId, row.title, row.sessionId, row.count]),
    [['daily', 'Report 5', 'cron:5', 3], ['other', 'Report 3', 'cron:3', 1]])
  const [other] = automationShortcuts(rows, 'q')
  assert.notEqual(other!.key, shortcuts[0]!.key)
  const chat = { ...run(8), sessionId: 'web:chat-example', automation: undefined, mode: 'session' as const, isDirectChat: true }
  assert.equal(projectUnreadCount([...rows, chat], 'p'), 6)
  assert.equal(projectUnreadCount([...rows, chat], 'q'), 1)
  assert.deepEqual(resumeChats([...shortcuts, other!, { projectId: 'p', sessionId: chat.sessionId, latestUnreadAt: at(9) }], time(10), 1)
    .map(row => row.sessionId), [chat.sessionId, 'cron:5', 'cron:4', 'cron:3'])
})

test('only host-confirmed independent Web takeovers resume; agent replies never drive attention', () => {
  const at = (day: number) => new Date(time(day)).toISOString()
  const wire = { sessionId: 'web:chat-created', mode: 'session', parentSessionId: null, createdBySessionId: 'creator',
    lastUserMessageAt: at(5), lastActivityAt: at(14), finalReplyTimes: [at(3), at(10)] }
  const parse = (attentionEligible?: unknown) => parseSessionSummary({ sessions: [{ ...wire, attentionEligible }] }, 'p')[0]!
  const row = parse(true)
  assert.equal(isAttentionChat(row, 'p'), true)
  assert.equal(isAttentionChat(row, 'q'), false)
  for (const flag of [false, undefined, 'true', 1]) assert.equal(isAttentionChat(parse(flag), 'p'), false)
  for (const patch of [{ mode: 'task' }, { mode: 'call' }, { automation: {} }, { parentSessionId: 'parent' },
    { channelAddress: {} }, { channelSource: {} }, { projectId: undefined }, { lastUserMessageAt: undefined },
    { lastUserMessageAt: '2026' }, { sessionId: 'other' }]) {
    assert.equal(isAttentionChat({ ...row, ...patch } as SidebarSession, 'p'), false)
  }
  const chat = attentionChatRow(row)
  assert.equal(chat.finalReplyTimes, undefined)
  assert.deepEqual(row.finalReplyTimes, wire.finalReplyTimes)
  assert.equal(projectUnreadCount([row], 'p'), 0)
  const candidate = { ...chat, projectId: 'p' }
  assert.deepEqual(resumeChats([candidate], time(6)), [candidate])
  assert.deepEqual(resumeChats([candidate], time(14)), [])
})
