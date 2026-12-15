import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import type { SessionManager } from '../sessions/session-manager.ts'
import { projectWorkPlugin } from './work-routes.ts'
import { attentionSchema } from './attention.ts'
import { projectFocusSnapshotSchema, type ProjectFocusSnapshot } from './focus-contract.ts'
import type { PresentationSource } from './presentation-contract.ts'

const path = '/api/work/attention'
const headers = { authorization: 'Bearer fixture' }
function routes(projectFocus?: () => ProjectFocusSnapshot | undefined, linked = new Set<string>()) {
  const app = new Hono()
  // No history or model APIs available to this handler.
  const sessions = { alignment: projectFocus && { store: { projectFocus, associatedTopicSessions: () => linked } } } as unknown as SessionManager
  projectWorkPlugin(sessions, async request => request.headers.get('authorization') === headers.authorization)(app)
  return app
}

test('attention authorizes before reading focus and never guesses without saved evidence', async () => {
  let reads = 0
  const app = routes(() => { reads++; return undefined })
  assert.equal((await app.request(path)).status, 401)
  assert.equal(reads, 0)
  assert.equal((await routes().request(path, { headers })).status, 501)
  const response = await app.request(path, { headers })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { directions: [] })
  assert.equal(reads, 1)
})

function fixture() {
  const evidence: PresentationSource[] = []
  function cite(sessionId: string, at?: string, kind: PresentationSource['kind'] = 'human') {
    const ref = { sessionId, physicalId: `private-${evidence.length}`, id: 'record:1' }
    evidence.push({ ...ref, at, kind, text: 'private excerpt' })
    return ref
  }
  const first = cite('a', '2025-01-01T09:00:00Z')
  const later = cite('a', '2025-01-03T01:30:00+02:00')
  const future = '2026-01-01T12:00:00Z'
  cite('a', future) // uncited
  function group(key: string, sources: typeof first[], state = 'completed') {
    return { category: key, purpose: 'purpose', motivation: 'private', topicKeys: [`private-${key}`],
      cards: [{ id: key, title: 'private card', state, markdown: 'private', sources, stateSources: sources.slice(0, 1) }] }
  }
  const groups = [
    group('one', [first, cite('a', '2025-01-02T03:00:00Z'), cite('a', future, 'assistant'), cite('b', future, 'report')]),
    group('two', [first, later, cite('b', '2025-01-02T00:00:00Z')]),
    group('three', [cite('a', future)], 'deferred'), group('four', [cite('c', future)], 'abandoned'),
    group('five', [cite('d'), cite('d', '2025-02-31T01:02:03Z'), cite('d', '2025-02-01T01:02:03')]),
    group('six', [first]),
  ]
  const hierarchy = [
    { id: 'nested', title: 'child', purpose: 'child', parentId: 'top', groupIndexes: [1, 2, 3] },
    { id: 'top', title: 'Direction', purpose: 'Reason', groupIndexes: [0] },
    { id: 'empty', title: 'ignored', purpose: 'ignored', groupIndexes: [4] },
    { id: 'other', title: 'Other', purpose: 'Separate', groupIndexes: [5] },
  ]
  return projectFocusSnapshotSchema.parse({ inferredAt: future, origin: 'model_interpretation', inputCount: groups.length,
    omittedCount: 0, sources: groups.map(g => ({ key: g.topicKeys[0], sequence: 1 })), evidence, result: { groups, hierarchy } })
}

test('attention merges descendants, deduplicates cited UTC dates per root and excludes private fields', async () => {
  const focus = fixture()
  const app = routes(() => focus)
  const read = async () => attentionSchema.parse(await (await app.request(path, { headers })).json())
  const snapshot = await read()
  const [main, other] = snapshot.directions
  assert.notEqual(main.id, other.id)
  assert.deepEqual(snapshot.directions, [
    { id: main.id, title: 'Direction', purpose: 'Reason', members: [
      { sessionId: 'a', at: '2025-01-02T23:30:00.000Z', days: 2 },
      { sessionId: 'b', at: '2025-01-02T00:00:00.000Z', days: 1 },
    ] },
    { id: other.id, title: 'Other', purpose: 'Separate', members: [{ sessionId: 'a', at: '2025-01-01T09:00:00.000Z', days: 1 }] },
  ])
  focus.result.hierarchy!.reverse()
  assert.deepEqual(await read(), snapshot)
  focus.result.hierarchy = undefined
  const legacy = await read()
  assert.deepEqual(legacy.directions.map(d => d.title), ['one', 'two', 'six'])
  assert(!JSON.stringify(legacy).includes('private'))
  focus.result.groups.reverse()
  assert.deepEqual((await read()).directions, legacy.directions.reverse())
})

test('a Work link supersedes the standalone placement without dropping the Work citation', async () => {
  const focus = fixture()
  focus.sources[5]!.key = 'session:a'
  focus.result.groups[5]!.topicKeys = ['session:a']
  const app = routes(() => focus, new Set(['a']))
  const response = attentionSchema.parse(await (await app.request(path, { headers })).json())
  assert.deepEqual(response.directions.map(d => d.title), ['Direction'])
  assert.deepEqual(response.directions[0]!.members.map(m => m.sessionId), ['a', 'b'])
})

test('shared citations remain traceable but cannot place a moved chat under its former root', async () => {
  const focus = fixture()
  focus.sources[5]!.key = 'session:a'
  focus.result.groups[5]!.topicKeys = ['session:a']
  const response = attentionSchema.parse(await (await routes(() => focus).request(path, { headers })).json())
  assert.deepEqual(response.directions.map(d => [d.title, d.members.map(m => m.sessionId)]), [
    ['Direction', ['b']], ['Other', ['a']],
  ])
  assert(focus.result.groups[1]?.cards?.[0]?.sources.some(s => s.sessionId === 'a'))
})
