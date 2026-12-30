import assert from 'node:assert/strict'
import test from 'node:test'
import { createAutomationReplies } from './automation-reply-client.ts'
import { parseSessionGraph } from './folders-sidebar.ts'

const project = 'one', run = 'cron:result', chat = 'web:chat-7c013d13-700a-42b2-a3d7-e616de9d162c'
const discussion = { projectId: project, runSessionId: run, sessionId: chat, jobId: 'job', jobName: 'Job',
  publishedAt: '2026-10-01T00:00:00Z', excerpt: 'Result', title: 'Conversation' }
const client = () => createAutomationReplies(() => 'https://example.test')

test('discussion lookups accept short chat tokens and legacy UUIDs, not malformed tokens', async t => {
  let sessionId = 'web:chat-z0123456789a'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ discussion: { ...discussion, sessionId } }))
  for (const id of [sessionId, chat]) {
    sessionId = id
    assert.equal((await client().load!(project, run, run))?.sessionId, id)
  }
  sessionId = 'web:chat-Z0123456789a'
  assert.equal(await client().load!(project, run, run), undefined)
})

test('only direct chats retain a cron reply hint', () => {
  const rows = parseSessionGraph({ nodes: [], sessions: [
    { sessionId: chat, automationReplyTo: run }, { sessionId: 'web:chat-other', automationReplyTo: chat },
    { sessionId: run, automationReplyTo: run }, { sessionId: 'web:chat-normal' },
  ] })
  assert.deepEqual(rows.map(row => row.automationReplyTo), [run, undefined, undefined, undefined])
})

test('only explicit recreation sends after deletion; delivery_unknown can only be checked', async t => {
  const replies = client(), state = replies.state!(project, run)
  const requests: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    if (!init.body) return Response.json({ discussion: { ...discussion, sourceMissing: true } })
    requests.push(JSON.parse(String(init.body)))
    return Response.json({ error: requests.length === 1 ? 'discussion_deleted' : 'delivery_unknown' }, { status: 409 })
  })
  state.draft = 'Hello'
  await assert.rejects(replies.send(project, run, state.draft))
  assert.equal(state.closed, 'deleted')
  await assert.rejects(replies.send(project, run, state.draft))
  await assert.rejects(replies.send(project, run, state.draft, true))
  assert.equal(state.failure, 'unknown')
  await assert.rejects(replies.send(project, run, 'Edited', true))
  assert.equal(requests.length, 2)
  assert.equal(requests[1]!.recreate, true)
  assert.notEqual(requests[1]!.requestId, requests[0]!.requestId)
  assert.equal((await replies.load!(project, run, run))?.sourceMissing, true)
  assert.equal(state.draft, 'Hello')
})

test('a late lookup cannot replace a newer result, and a mismatched response cannot navigate', async t => {
  const replies = client(), state = replies.state!(project, run)
  const late = Promise.withResolvers<Response>()
  let n = 0
  t.mock.method(globalThis, 'fetch', async () => {
    if (++n === 1) return late.promise
    if (n === 2) return Response.json({ discussion: null, deleted: true })
    return Response.json({ discussion: { ...discussion, projectId: 'wrong' } })
  })
  const pending = replies.load!(project, run, run)
  await replies.load!(project, run, run)
  late.resolve(Response.json({ discussion }))
  assert.equal(await pending, undefined)
  assert.equal(state.closed, 'deleted')
  assert.equal(state.link, undefined)
  assert.equal(await replies.load!(project, run, chat), undefined)
  assert.equal(state.lookup, 'failed')
  assert.notEqual(replies.state!('other', run), state)
})

test('archived replies require recreation; enforce UTF-16 limits and retry unavailable workspaces', async t => {
  const replies = client(), state = replies.state!(project, run)
  const requests: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    if (!init.body) return Response.json({ discussion: null, archived: true })
    requests.push(JSON.parse(String(init.body)))
    if (requests.length === 1) return Response.json({ error: 'discussion_archived' }, { status: 409 })
    if (requests.length === 2) return Response.json({ error: 'workspace_unavailable' }, { status: 409 })
    return Response.json({ discussion })
  })
  state.draft = '🌕'.repeat(8000)
  await assert.rejects(replies.send(project, run, '   '))
  await assert.rejects(replies.send(project, run, state.draft + 'x'))
  assert.equal(requests.length, 0)
  await assert.rejects(replies.send(project, run, state.draft))
  assert.equal(state.closed, 'archived')
  await replies.load!(project, run, run)
  await assert.rejects(replies.send(project, run, state.draft))
  await assert.rejects(replies.send(project, run, state.draft, true))
  assert.equal(state.failure, 'workspace')
  assert.equal(state.draft.length, 16000)
  await replies.send(project, run, state.draft, true)
  assert.equal(requests[1]!.recreate, true)
  assert.deepEqual(requests[1], requests[2])
  assert.equal(state.draft, '')
  assert.equal(state.closed, undefined)
})

test('offline responses preserve intent, while editing changes it; refused lookups do not imply deletion', async t => {
  const replies = client(), state = replies.state!(project, run)
  const ids: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    if (!init.body) return Response.json({ error: 'expired' }, { status: 404 })
    ids.push(JSON.parse(String(init.body)).requestId)
    if (ids.length === 1) throw TypeError('offline')
    return Response.json({ error: 'unavailable' }, { status: 503 })
  })
  state.draft = 'A'
  await assert.rejects(replies.send(project, run, state.draft))
  await assert.rejects(replies.send(project, run, state.draft))
  state.draft = 'B'
  await assert.rejects(replies.send(project, run, state.draft))
  assert.equal(ids[0], ids[1])
  assert.notEqual(ids[1], ids[2])
  await replies.load!(project, run, run)
  assert.equal(state.lookup, 'failed')
  assert.equal(state.draft, 'B')
  assert.equal(state.closed, undefined)
})

test('an older publication is scoped to one host and run; uncertain admission stays inspectable, never reposted', async t => {
  let host = 'https://one.test'
  const replies = createAutomationReplies(() => host)
  const receipt = { jobId: 'job', runId: 'result', status: 'failed', timedOut: true,
    startedAt: discussion.publishedAt, publishedAt: discussion.publishedAt }
  const pending = Promise.withResolvers<Response>()
  let reads = 0
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(init.method, undefined)
    assert.equal(url.searchParams.get('sessionId'), run)
    if (++reads === 1) return pending.promise
    if (reads === 2) return Response.json({ discussion: null })
    return Response.json({ discussion, publication: { ...receipt, runId: 'other' } })
  })
  const old = replies.state!(project, run)
  old.draft = 'Uncertain draft'
  const read = replies.load!(project, run, run)
  host = 'https://two.test'
  const current = replies.state!(project, run)
  await replies.load!(project, run, run)
  pending.resolve(Response.json({ discussion, publication: receipt, deliveryUnknown: true }))
  await read
  assert.equal(current.draft, '')
  assert.equal(current.publication, undefined)
  assert.equal(current.link, undefined)
  assert.equal(old.link?.sessionId, chat)
  assert.deepEqual(old.publication, receipt)
  assert.equal(old.deliveryUnknown, true)
  assert.equal(old.draft, 'Uncertain draft')
  await replies.load!(project, run, run)
  assert.equal(current.lookup, 'failed')
  assert.equal(current.publication, undefined)
  host = 'https://one.test'
  await assert.rejects(replies.send(project, run, old.draft))
  assert.equal(reads, 3)
  assert.equal(client().state!(project, run).draft, '')
})

test('a tab switch during admission cannot trigger a competing lookup or another send', async t => {
  const replies = client(), state = replies.state!(project, run)
  const pending = Promise.withResolvers<Response>()
  const fetch = t.mock.method(globalThis, 'fetch', () => pending.promise)
  state.draft = 'Check this'
  const admission = replies.send(project, run, state.draft)
  assert.equal(await replies.load!(project, run, run), undefined)
  await assert.rejects(replies.send(project, run, state.draft))
  assert.equal(fetch.mock.callCount(), 1)
  pending.resolve(Response.json({ discussion }))
  await admission
  assert.equal(state.link?.sessionId, chat)
  assert.equal(state.draft, '')
})
