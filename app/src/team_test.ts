import assert from 'node:assert/strict'
import test from 'node:test'
import 'vue'
import { createMobileClientContext, createTeamClientContext } from './installation-context.ts'

test('team client is neither a desktop administrator nor a mobile installation', () => {
  const origin = 'https://team.example'
  const context = createTeamClientContext(origin)
  assert.equal(context.mode, 'client')
  assert.equal(context.localNodeId, 'team-client')
  assert.notEqual(context.localNodeId, createMobileClientContext(origin).localNodeId)
  assert.equal(context.apiBase, origin)
  assert.equal(context.mainWorkspace, undefined)
})

test('member workbench scopes storage, transport, ownership and reply receipts', async t => {
  const values = new Map<string, string>()
  const previous = globalThis.fetch
  Object.assign(globalThis, {
    document: { querySelector: () => ({ getAttribute: () => '1' }) },
    localStorage: {
      setItem(key: string, value: string) { values.set(key, value) },
      getItem(key: string) { return values.get(key) ?? null },
    },
  })
  t.after(() => {
    globalThis.fetch = previous
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const m = await import('./team.ts')
  const { canAdministerDevices } = await import('./components/device-administration.ts')
  assert.equal(canAdministerDevices(createTeamClientContext('https://team.example')), false)
  const origin = 'https://team.example'
  const user = '用户 B'
  const posted: unknown[] = []
  const state = { user, initialUser: 'A', owners: { 'web:b': user }, personal: { 'web:b': { readAt: 1000 } } }
  let redirected = false
  globalThis.fetch = m.memberFetch(async (path, init) => {
    const headers = new Headers(init?.headers)
    assert.equal(init?.credentials, 'same-origin')
    assert.equal(headers.has('Authorization'), false)
    if (path === '/api/team') return Response.json({ user, projects: [{ id: 'p', name: 'P', subscribed: false }] })
    assert.equal(headers.get('X-Shadow-User'), encodeURIComponent(user))
    if (path === '/expired') return new Response(null, { status: 401 })
    if (init?.body) { posted.push(JSON.parse(String(init.body))); return Response.json({}) }
    assert.equal(path, '/projects/p/api/team/state')
    return Response.json(state)
  }, origin, () => { redirected = true })
  const { createLiveClient } = await import('./live-client.ts')
  const opened: string[] = []
  class Events extends EventTarget {
    constructor(url: string) { super(); opened.push(url) }
    close() {}
  }
  Object.assign(globalThis, { EventSource: Events })
  t.after(() => { Reflect.deleteProperty(globalThis, 'EventSource') })
  let probes = 0
  const live = createLiveClient(origin, { ticket: async () => { probes++; return ['test'] }, socket: () => { throw Error() } })
  try {
    live.subscribe({ kind: 'chat', projectId: 'p', sessionId: 'web:b' }, { event() {}, reset() {} })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(probes, 0)
    assert.equal(new URL(opened[0]!).pathname, '/api/live')
  } finally { live.dispose() }
  await m.loadTeam()
  assert.equal(m.canWriteSession('p', 'web:b'), false)
  assert.equal(m.canWriteSession('p', ''), true)
  m.refreshTeamState('p')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(m.canWriteSession('p', 'web:b'), true)
  assert.equal(m.canWriteSession('p', 'web:legacy'), false)
  assert.equal(m.sessionOwner('p', 'web:legacy'), 'A')
  assert.equal(m.otherOwner('p', 'web:b'), undefined, 'do not repeat the signed-in user')
  assert.equal(m.otherOwner('p', 'web:legacy'), 'A')
  assert.equal(m.otherOwner('p', 'web:new', 'web:new'), undefined, 'unclaimed local draft')
  assert.equal(m.otherOwner('p', 'bot:1'), undefined, 'no personal label for a BOT')
  assert.equal(m.sessionOwner('p', 'bot:1'), undefined)
  assert.throws(() => m.parseState({ ...state, owners: { other: 2 } }))
  const { unreadReplies } = await import('./reply-reads.ts')
  const times = [new Date(1000).toISOString(), new Date(2000).toISOString()]
  const unread = unreadReplies({ projectId: 'p', sessionId: 'web:b', finalReplyTimes: times, readThrough: times[1] })
  assert.deepEqual([...unread.keys()], [times[1]])
  await m.updatePersonal('p', 'web:b', { following: true })
  m.confirmMemberRead('p', 'web:b', 2000)
  m.confirmMemberRead('p', 'web:b', 500)
  await m.subscribe('p', true)
  assert.deepEqual(posted, [{ sessionId: 'web:b', following: true }, { id: 'p', subscribed: true }])
  assert.deepEqual(m.personal('p', 'web:b'), { following: true, readAt: 2000 })
  assert.equal(m.team.projects[0]?.subscribed, true)
  await fetch('/expired', { headers: { Authorization: 'unused' } })
  assert.equal(redirected, true)
  m.userStorage().setItem('draft', 'mine')
  m.team.user = 'A'
  assert.equal(m.userStorage().getItem('draft'), null)
  assert.equal(values.has('draft'), false)
})
