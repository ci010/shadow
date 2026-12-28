import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { legacySessionTopicSequence, sessionTopicSequence } from '../sessions/lightweight-topic.ts'
import { attentionBriefSchema, briefItemLimit } from './attention-brief.ts'
import { projectFocusSnapshotSchema, type ProjectFocusSnapshot } from './focus-contract.ts'
import { projectWorkPlugin } from './work-routes.ts'

const path = '/api/work/briefing'
const headers = { authorization: 'Bearer fixture' }
const key = (id: number) => `work:00000000-0000-0000-0000-${String(id).padStart(12, '0')}`
const old = '2025-01-01T00:00:00.000Z'
const now = '2025-03-01T00:00:00.000Z'
function chat(id: string, projectId: string): SessionState {
  return { projectId, sessionId: `web:chat-${id}`, topic: id, segmentIndex: 0, lastUserMessageAt: old, lastActivityAt: now }
}
function snapshot(...chats: SessionState[]) {
  const sources = chats.map(state => ({ key: `session:${state.sessionId}`, sequence: sessionTopicSequence(state) }))
  const refs = chats.map(({ sessionId }) => ({ sessionId, physicalId: 'private physical', id: 'private record' }))
  const evidence = refs.map((ref, i) => ({ ...ref, kind: i ? 'assistant' : 'human', text: 'private excerpt', at: i ? '2025-02-01T01:00:00+01:00' : old }))
  evidence.push({ ...evidence[0], id: 'uncited', at: now })
  const cards = ['reported_complete', 'deferred', 'abandoned'].map(state => ({ id: state, state, title: 'Real card', markdown: 'Details', sources: refs, stateSources: [refs[0]] }))
  const group = { category: 'Detail', purpose: 'private', motivation: 'private', topicKeys: sources.map(s => s.key), cards }
  return projectFocusSnapshotSchema.parse({ inferredAt: now, origin: 'model_interpretation', sources, inputCount: sources.length,
    omittedCount: 0, evidence, result: { groups: [group], hierarchy: [{ id: 'root', title: 'Broad', purpose: 'private', groupIndexes: [0] }] } })
}
function work(id: number, status = 'pending') {
  return { key: key(id), status, title: `Note ${id}`, summary: '', definition: 'Goal', changedAt: now, blockedReason: '', revision: 1 }
}
function fixture(projectId = 'one') {
  const app = new Hono()
  const a = chat('a', projectId), b = chat('b', projectId)
  const states = new Map([a, b].map(s => [s.sessionId, s]))
  const data = { focus: snapshot(a, b) as ProjectFocusSnapshot | undefined, images: undefined as string[] | undefined, records: [] as ReturnType<typeof work>[],
    deadline: null as string | null, denied: new Set<string>(), links: new Map<string, Set<string>>(), requests: new Map<string, string>(), reads: 0 }
  // No history, model, full overview, or other Project access available.
  const sessions = { projectId, alignment: { store: {
    projectFocus() { data.reads++; return data.focus }, workRecords: () => data.records,
    topicWorkLinks: (ids: string[]) => new Map(ids.map(id => [id, data.links.get(id) ?? new Set()])),
  } }, listSessions: () => [...states.values()], getSessionState: (id: string) => states.get(id),
  assertFolderAccess(id: string) { if (data.denied.has(id)) throw new Error('private') },
  inputs: { get: (sessionId: string) => data.requests.has(sessionId) ? { id: `ask-${sessionId}`, sessionId,
    questions: data.images ? [{content:'Pick a design',images:data.images}] : undefined,
    recipient: { sessionId, kind: data.requests.get(sessionId) }, createdAt: old, deadline: data.deadline, question: 'Please decide', origin: { toolCallId: 'private' } } : null },
  } as unknown as SessionManager
  projectWorkPlugin(sessions, req => req.headers.get('authorization') === headers.authorization)(app)
  async function read() {
    const res = await app.request(`${path}?projectId=other`, { headers })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const text = await res.text()
    assert.doesNotMatch(text, /private|uncited/)
    return attentionBriefSchema.parse(JSON.parse(text))
  }
  return { app, read, a, b, states, data }
}

test('briefing authorizes first, remains Project-bound even with identical local IDs and fails closed without a Project', async () => {
  const one = fixture(), two = fixture('two')
  assert.equal((await one.app.request(path)).status, 401)
  assert.equal(one.data.reads, 0)
  assert.equal((await fixture('').app.request(path, { headers })).status, 501)
  two.data.focus!.result.groups[0].cards![0].title = 'Other'
  const left = await one.read(), right = await two.read()
  assert.equal(left.projectId, 'one'); assert.equal(right.projectId, 'two')
  assert.equal(left.items[0].id, right.items[0].id)
  assert.equal(left.items[0].title, 'Real card'); assert.equal(right.items[0].title, 'Other')
  two.a.projectId = 'one'
  assert.deepEqual((await two.read()).items, [])
})

test('briefing uses fine cards, cited timestamps and exact sequence freshness, not activity, inference time or global revision', async () => {
  const { a, b, data, read } = fixture()
  a.completed = true
  const focus = data.focus = snapshot(a, b)
  focus.sources[0].sequence = legacySessionTopicSequence(a)!
  const { items, partial } = await read()
  assert.equal(partial, false)
  assert.deepEqual(items, [{ id: 'topic:reported_complete', kind: 'topic', title: 'Real card', markdown: 'Details', group: 'Detail',
    state: 'reported_complete', sessionIds: [b.sessionId, a.sessionId], stale: false, at: '2025-02-01T00:00:00.000Z', version: items[0].version }])
  focus.inferredAt = old; focus.revision = 99; focus.result.groups[0].cards![0].sources.reverse()
  b.lastActivityAt = old
  assert.deepEqual((await read()).items, items)
  b.lastUserMessageAt = now
  assert.equal((await read()).items[0].stale, true)
  for (const source of focus.evidence!) source.at = '2025-02-31T00:00:00Z'
  assert.equal((await read()).items[0].at, null)
  assert.equal((await read()).items[0].version, items[0].version)
  focus.result.groups[0].cards![0].markdown = 'Update'
  assert.notEqual((await read()).items[0].version, items[0].version)
  delete focus.result.groups[0].cards
  assert.deepEqual(await read(), { projectId: 'one', items: [], partial: true })
})

test('Home uses only fresh readable card citations, in first occurrence order with semantic versions', async () => {
  const { a, b, data, read } = fixture()
  const card = data.focus!.result.groups[0].cards![0]
  a.completed = true
  data.focus!.sources[0].sequence = sessionTopicSequence(a)
  card.sources.unshift(card.sources[0])
  const legacy = (await read()).items[0]
  card.homeMarkdown = 'Change @chat[2]\n::note[Context]\n::steps[One|Two]\n::status'
  const item = (await read()).items[0]
  assert.equal(item.homeMarkdown, card.homeMarkdown)
  assert.equal(item.markdown, legacy.markdown)
  assert.equal(item.id, legacy.id)
  assert.notEqual(item.version, legacy.version)
  assert.deepEqual(item.sessionIds, [a.sessionId, b.sessionId])
  card.sources.reverse()
  assert.notEqual((await read()).items[0].version, item.version)
  card.sources.reverse()
  card.homeMarkdown += '\nMore'
  assert.notEqual((await read()).items[0].version, item.version)
  for (const invalid of ['@chat[0]', '@chat[3]', 'https://example.org', 'web:chat-other', '::status[done]', '::steps[one]',
    `::note[${'a'.repeat(241)}]`, `::steps[one|${'b'.repeat(81)}]`, '::status\n'.repeat(5)]) {
    card.homeMarkdown = invalid
    assert.deepEqual((await read()).items[0], legacy)
  }
  card.homeMarkdown = `::note[${'a'.repeat(240)}]\n::steps[one|${'b'.repeat(80)}]\n::status\n::note[x]`
  assert.equal((await read()).items[0].homeMarkdown, card.homeMarkdown)
  card.homeMarkdown = item.homeMarkdown
  data.denied.add(b.sessionId)
  assert.deepEqual((await read()).items, [])
  data.denied.clear()
  b.lastUserMessageAt = now
  const stale = (await read()).items[0]
  assert.equal(stale.stale, true)
  assert.equal(stale.homeMarkdown, undefined)
  assert.equal(stale.version, item.version)
})

test('briefing suppresses unreadable or deleted sources and does not invent Work associations or duplicate Work as a card', async () => {
  const { a, b, data, states, read } = fixture()
  data.denied.add(a.sessionId)
  assert.deepEqual(await read(), { projectId: 'one', items: [], partial: true })
  data.denied.clear()
  states.delete(a.sessionId)
  assert.deepEqual((await read()).items, [])
  states.set(a.sessionId, a)
  a.mode = 'task'
  assert.deepEqual((await read()).items, [])
  a.mode = 'session'
  const note = { ...work(1, 'blocked'), summary: 'Progress', blockedReason: 'Waiting for input', changedAt: old }
  data.records.push(note, work(2, 'cancelled'), work(3, 'done'))
  data.links.set(b.sessionId, new Set([note.key]))
  const { items } = await read()
  assert.deepEqual(items.map(item => item.id), [key(1), key(3)])
  assert.deepEqual(items[0], { kind: 'work', id: key(1), title: 'Note 1', state: 'blocked', markdown: 'Waiting for input\n\nProgress',
    workKey: key(1), at: old, sessionIds: [b.sessionId], version: items[0].version })
  assert.equal(items[1].markdown, 'Goal'); assert.deepEqual(items[1].sessionIds, [])
  note.revision++; note.changedAt = now
  assert.equal((await read()).items[0].version, items[0].version)
  note.summary = 'New progress'
  assert.notEqual((await read()).items[0].version, items[0].version)
})

test('only published user requests are projected; requests, blockers and recent changes win the response budget', async () => {
  const { data, read, a, b } = fixture()
  data.focus = undefined
  data.requests.set(a.sessionId, 'parent'); data.requests.set(b.sessionId, 'caller')
  assert.deepEqual((await read()).items, [])
  data.requests.set(a.sessionId, 'user')
  data.deadline = '2000-01-01T00:00:00.000Z'
  assert.deepEqual((await read()).items, [])
  data.deadline = null
  data.records.push(...Array.from({ length: briefItemLimit }, (_, i) => ({ ...work(i), changedAt: old })),
    { ...work(501, 'blocked'), changedAt: old }, work(502))
  const { items, partial } = await read()
  assert.equal(partial, true); assert.equal(items.length, briefItemLimit)
  assert.deepEqual(items[0], { id: `request:ask-${a.sessionId}`, title: 'a', kind: 'request', markdown: 'Please decide', state: 'waiting',
    at: old, sessionIds: [a.sessionId], version: items[0].version })
  assert.equal(items[1].id, key(501)); assert.equal(items[2].id, key(502))
  data.requests.clear()
  assert.equal((await read()).items[0].id, key(501))
})

test('only a pending user question may carry up to three private preview references', async () => {
  const { data, a, read } = fixture()
  data.requests.set(a.sessionId, 'user')
  data.images = ['uploads/a.png','uploads/b.png','uploads/c.png','uploads/d.png']
  const result = await read()
  assert.deepEqual(result.items[0].previews, data.images.slice(0,3))
  assert.equal(result.items[0].markdown, 'Pick a design')
  assert.equal(result.items[1].previews, undefined)
  const malformed = (patch: object) => attentionBriefSchema.safeParse({ ...result, items: [{ ...result.items[0], ...patch }] }).success
  assert.equal(malformed({ previews: ['uploads/a.png', 'https://example.org/b.png'] }), false)
  assert.equal(malformed({ id: 'topic:untrusted', kind: 'topic' }), false)
  data.denied.add(a.sessionId)
  assert.equal((await read()).items.length, 0)
})
