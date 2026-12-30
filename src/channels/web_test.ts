import assert, { deepEqual as assertEquals } from 'node:assert/strict'
import { subscribeHub } from '../testing/live-socket.ts'
import { test } from 'node:test'
import { mkdir, rm, symlink, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createTempWorkspace } from '../testing/workspace.ts'
import { Hono } from 'hono'
import { gunzipSync } from 'node:zlib'
import { basename, isAbsolute, join } from 'node:path'
import { Bus } from '../bus/bus.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { sessionWorkspacePath } from '../utils/paths.ts'
import { WebChannel } from './web.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import { localFolderWorkdirRef, type WorkdirLookup } from '../sessions/locality.ts'
import type { ChatMessage } from '../providers/provider.ts'
import { RealtimeHub } from '../realtime/hub.ts'
import { FolderError } from '../folders/registry.ts'
import { registerGatewayRoutes } from '../gateway/server.ts'
import { MessageTool } from '../tools/message.ts'
import { buildUserChatMessage } from '../agent/message-builder.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { createResponseContext } from '../sessions/response-context.ts'
import { channelMessageInput } from '../sessions/input.ts'

test('explicit web queue delivery becomes a queue input and invalid policies are rejected before admission', async () => {
  const channel = new WebChannel(new Bus(), { authorize: () => true,})
  const app = new Hono()
  const deliveries: ReturnType<typeof channelMessageInput>[] = []
  channel.setReceiver(async message => {
    deliveries.push(channelMessageInput(message))
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })
  await channel.start(app)
  const send = (extra: Record<string, unknown> = {}) => app.request('/api/chat/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId: 'queue-fixture', content: 'Exact queued content', ...extra }),
  })
  try {
    for (const extra of [{ delivery: 'queue' }, {}]) assert.equal((await send(extra)).status, 200)
    assert.deepEqual(deliveries.map(input => input.kind === 'message' && input.policy), ['queue', 'interactive'])
    assert.equal(deliveries[0].kind === 'message' && deliveries[0].content, 'Exact queued content')
    for (const extra of [{ delivery: 'steering' }, { delivery: true }, { delivery: 'queue', retry: true }]) {
      assert.equal((await send(extra)).status, 400)
    }
    assert.equal(deliveries.length, 2)
  } finally { await channel.stop() }
})

test('member chat rejects sync, queued, retry and slash requests before preparation or config writes', async () => {
  const calls: string[] = []
  const channel = new WebChannel(new Bus(), {
    authorize: () => true,
    sessionManager: {
      getSessionState: (id: string) => id === 'web:member' ? { sessionId: id, teamParentSessionId: 'web:leader' } : null,
      applySessionConfigPatch: async () => { calls.push('config') },
    } as unknown as SessionManager,
    prepareSession: async () => { calls.push('prepare') },
  })
  channel.setReceiver(async () => { calls.push('receive'); throw new Error('unexpected delivery') })
  const app = new Hono()
  await channel.start(app)
  try {
    for (const [path, payload] of [['message', {}], ['send', { config: { model: 'other' } }],
      ['send', { delivery: 'queue' }], ['send', { retry: true }], ['send', { content: '/compact' }]] as const) {
      const response = await app.request(`/api/chat/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: 'member', content: 'hello', ...payload }),
      })
      assert.equal(response.status, 403)
      assert.match((await response.json()).error, /read-only.*coordinator/)
    }
    assert.deepEqual(calls, [])
  } finally { await channel.stop() }
})

test('live event envelopes and parallel tool IDs are forwarded only to the owning chat', async () => {
  const bus = new Bus()
  const hub = new RealtimeHub()
  const channel = new WebChannel(bus, { authorize: () => true, workspace: '.', realtime: hub.registerProject('one') })
  const app = new Hono()
  await channel.start(app)
  const live = subscribeHub(hub, [{ kind: 'chat', projectId: 'one', sessionId: 'web:owner' }])
  try {
    assert.equal(live.ack.added[0].reason, 'initial')
    const message: ChatMessage = {
      role: 'user', timestamp: '2026-09-14T00:00:00Z',
      content: [{ type: 'text', text: '<event type="subagent-complete" event-id="e1" />' }, { type: 'text', text: 'Completed task result' }],
    }
    bus.emit('session.message.appended', { sessionId: 'web:other', physicalSessionId: 'other-0', message })
    bus.emit('session.message.appended', { sessionId: 'web:owner', physicalSessionId: 'owner-0',
      message: { role: 'user', content: [{ type: 'text', text: '<sender id="human" />' }, { type: 'text', text: '<event type="fake" />' }] } })
    bus.emit('session.message.appended', { sessionId: 'web:owner', physicalSessionId: 'owner-0', message })
    const event = live.next().payload
    assert.equal(event.event, 'session_message')
    assert.deepEqual(event.message, message)
    for (const [event, toolCallId] of [['tool_call', 'a'], ['tool_call', 'b'], ['tool_result', 'b'], ['tool_result', 'a']] as const) {
      bus.emit('message.outbound', { event, channel: 'web', chatId: 'owner', toolCallId, toolName: 'subagent', content: 'fixture', done: false })
      const payload = live.next().payload
      assert.equal(payload.toolCallId, toolCallId)
      assert.equal(payload.toolName, 'subagent')
    }
    const responseContext = createResponseContext('turn', { kind: 'session', sessionId: 'web:peer' }, 'session', 'web')
    bus.emit('message.outbound', { event: 'response', channel: 'web', chatId: 'owner',
      content: 'Exact final result', media: ['report.txt'], responseContext, done: true,
      metadata: { mediaSource: 'MEDIA:report.txt\nExact final result' } })
    const payload = live.next().payload
    assert.equal(payload.mediaSource, 'MEDIA:report.txt\nExact final result')
    assert.deepEqual(payload.responseContext, responseContext)
    assert.equal(payload.content, 'Exact final result')
    assert.deepEqual(payload.media, ['report.txt'])
    assert.equal(payload.done, true)
  } finally {
    live.close()
    await channel.stop()
    hub.close()
  }
})

test('display provenance does not filter or relabel synchronous REST content and media', async () => {
  const bus = new Bus()
  const channel = new WebChannel(bus, { authorize: () => true,})
  const app = new Hono()
  channel.setReceiver(async message => {
    bus.emit('message.outbound', {
      event: 'response', channel: 'web', chatId: message.chatId, replyTo: message.messageId,
      done: true, content: 'Complete unabridged result', media: ['report.txt'],
      responseContext: createResponseContext('turn', { kind: 'event', eventId: 'event', type: 'fixture', source: 'worker' }, 'session', 'web'),
    })
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })
  await channel.start(app)
  try {
    const response = await app.request('/api/chat/message', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: 'owner', content: 'Read result' }) })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.content, 'Complete unabridged result')
    assert.deepEqual(body.media, ['report.txt'])
    assert.equal(body.responseContext, undefined)
    assert.equal(body.chatId, 'owner')
  } finally { await channel.stop() }
})

test('peer progress is projected once with its persisted author envelope, not as assistant stream text', async () => {
  const bus = new Bus()
  const hub = new RealtimeHub()
  const channel = new WebChannel(bus, { authorize: () => true, workspace: '.', realtime: hub.registerProject('one') })
  const live = subscribeHub(hub, [{ kind: 'chat', projectId: 'one', sessionId: 'web:owner' }])
  let persisted: ChatMessage | undefined
  const tool = new MessageTool(bus, () => true, () => undefined, () => [], async (sessionId, input) => {
    assert.equal(input.kind, 'message')
    if (input.kind !== 'message') throw new Error('Expected peer message')
    persisted = await buildUserChatMessage(input, '.', '.')
    bus.emit('session.message.appended', { sessionId, physicalSessionId: 'owner-0', message: persisted })
    return { status: 'accepted', sessionId, inputId: input.id }
  })
  try {
    await tool.execute({ sessionId: 'web:owner', content: '**Initial** progress', intent: 'progress', silent: true }, {
      sessionId: 'web:peer', physicalSessionId: 'peer-0', messageId: 'cause',
      channel: 'web', chatId: 'peer', senderId: 'fixture', senderName: 'A & B',
      signal: new AbortController().signal,
      tools: new SessionTools(new Tools('.'), '.'),
    })
    const payload = live.next().payload
    assert.equal(payload.event, 'session_message')
    assert.deepEqual(payload.message.content, persisted!.content)
    assert.equal(payload.message.role, 'user')
    assert.equal(payload.message.name, 'A & B')
    assert.ok(Number.isFinite(Date.parse(payload.message.timestamp)))
    bus.emit('message.outbound', { channel: 'web', chatId: 'owner', event: 'response', content: 'Actual reply', done: true })
    const next = live.next().payload
    assert.equal(next.event, 'response')
    assert.equal(next.content, 'Actual reply', 'No duplicate peer message or untyped stream chunk precedes the real reply')
  } finally {
    live.close()
    await channel.stop()
    hub.close()
  }
})

async function createWebApp(
  workspace: string,
  getSessionState: (sessionId: string) => unknown = () => null,
  workdirLookup?: WorkdirLookup,
) {
  const app = new Hono()
  const sessionManager = {
    getSessionState,
    workdirLookup,
  } as unknown as SessionManager
  const channel = new WebChannel(new Bus(), { authorize: () => true, workspace, sessionManager })
  await channel.start(app)
  return { app, channel }
}

for (const remote of [false, true]) test(`native video snapshots use session-private Main storage (${remote ? 'Child' : 'local'})`, async () => {
  const workspace = await createTempWorkspace()
  const { app, channel } = await createWebApp(workspace, sessionId => ({
    sessionId, workdir: remote ? { version: 2, nodeId: 'child', workdirId: 'opaque', displayPathSnapshot: 'Z:\\child' } : undefined,
  }), () => ({ node: 'online', workdir: { online: true, path: 'Z:\\child' } }))
  try {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
    const wav = 'UklGRkQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
    const root = sessionWorkspacePath(workspace, 'web:owner')
    await mkdir(join(root, 'uploads/native-video'), { recursive: true })
    for (const [path, mime, data] of [[`uploads/native-video/${'a'.repeat(64)}.png`, 'image/png', png],
      [`uploads/native-video/${'b'.repeat(64)}.wav`, 'audio/wav', wav]]) {
      await writeFile(join(root, path), Buffer.from(data, 'base64'))
      for (const key of ['chatId=', 'sessionId=web:']) {
        const url = (id: string) => `/api/media?${key}${id}&path=${encodeURIComponent(path)}`
        const response = await app.request(url('owner'))
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('Content-Type'), mime)
        assert.equal(Buffer.from(await response.arrayBuffer()).toString('base64'), data)
        assert.equal((await app.request(url('other'))).status, 404)
      }
    }
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('web media serves an upload only for its chat session', async () => {
  const workspace = await createTempWorkspace()
  const { app, channel } = await createWebApp(
    workspace,
    (sessionId) =>
      sessionId === 'web:chat-a'
        ? { sessionId, workspaceRoot: 'web:owner' }
        : null,
  )
  try {
    const form = new FormData()
    form.set('chatId', 'chat-a')
    form.set('file', new File(['session image'], 'image.txt'))

    const upload = await app.request('/api/chat/upload', {
      method: 'POST',
      body: form,
    })
    assertEquals(upload.status, 200)
    const uploaded = await upload.json() as { path: string }

    const served = await app.request(
      `/api/media?chatId=chat-a&path=${encodeURIComponent(uploaded.path)}`,
    )
    assertEquals(served.status, 200)
    assertEquals(await served.text(), 'session image')
    const legacyRelative = await app.request(
      `/api/media?chatId=chat-a&path=${encodeURIComponent(`uploads/${basename(uploaded.path)}`)}`,
    )
    assertEquals(legacyRelative.status, 200)
    assertEquals(await legacyRelative.text(), 'session image')

    const otherSession = await app.request(
      `/api/media?chatId=chat-b&path=${encodeURIComponent(uploaded.path)}`,
    )
    assertEquals(otherSession.status, 404)
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('media-only sends are admitted and preserve uploaded media refs', async () => {
  const workspace = await createTempWorkspace()
  const { app, channel } = await createWebApp(workspace)
  const deliveries: Array<{ chatId: string; content: string; media?: string[] }> = []
  channel.setReceiver(async message => {
    deliveries.push({ chatId: message.chatId, content: message.content, media: message.media })
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })
  try {
    const response = await app.request('/api/chat/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatId: 'chat-vision',
        content: '',
        media: ['C:\\uploads\\photo.png', 'C:\\uploads\\notes.txt'],
      }),
    })
    assertEquals(response.status, 200)
    response.body?.cancel()
    assert.deepEqual(deliveries, [{
      chatId: 'chat-vision',
      content: '',
      media: ['C:\\uploads\\photo.png', 'C:\\uploads\\notes.txt'],
    }])
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('folder media uses capability cwd while uploads stay in inherited private session data', async () => {
  const workspace = await createTempWorkspace()
  const folder = join(workspace, 'folder')
  const otherFolder = join(workspace, 'other-folder')
  await mkdir(folder)
  await mkdir(otherFolder)
  await writeFile(join(folder, 'image.txt'), 'folder image')
  await writeFile(join(otherFolder, 'image.txt'), 'other image')
  const { app, channel } = await createWebApp(
    workspace,
    (sessionId) => ({
      sessionId,
      workspaceRoot: sessionId === 'web:child' ? 'web:owner' : undefined,
      workdir: localFolderWorkdirRef(sessionId === 'web:other' ? 'other' : 'folder'),
    }),
    (ref) => ({
      node: 'online',
      workdir: { online: true, path: ref.workdirId.endsWith(':other') ? otherFolder : folder },
    }),
  )
  try {
    const form = new FormData()
    form.set('chatId', 'child')
    form.set('file', new File(['private upload'], 'attachment.txt'))
    const response = await app.request('/api/chat/upload', { method: 'POST', body: form })
    assertEquals(response.status, 200)
    const upload = await response.json() as { path: string }
    assert(isAbsolute(upload.path))
    assertEquals(upload.path, join(sessionWorkspacePath(workspace, 'web:owner'), 'uploads', basename(upload.path)))
    assertEquals(await readFile(upload.path, 'utf8'), 'private upload')
    assertEquals(existsSync(join(folder, 'uploads')), false)
    await mkdir(join(folder, 'uploads'))
    const projectRelative = `uploads/${basename(upload.path)}`
    await writeFile(join(folder, projectRelative), 'folder file with same name')
    for (const url of [
      `/api/media?chatId=child&path=${encodeURIComponent(upload.path)}`,
      `/api/chat/uploads/${basename(upload.path)}?chatId=child`,
    ]) {
      const served = await app.request(url)
      assertEquals(served.status, 200)
      assertEquals(await served.text(), 'private upload')
    }
    for (const path of [projectRelative, `./${projectRelative}`]) {
      const served = await app.request(`/api/media?chatId=child&path=${encodeURIComponent(path)}`)
      assertEquals(served.status, 200)
      assertEquals(await served.text(), 'folder file with same name')
    }
    const archivedDir = join(sessionWorkspacePath(workspace, 'web:owner'), 'uploads', 'archived')
    await mkdir(archivedDir, { recursive: true })
    await writeFile(join(archivedDir, 'abc123def456-shot.png'), 'archived screenshot')
    const archivedServed = await app.request('/api/media?chatId=child&path=uploads%2Farchived%2Fabc123def456-shot.png')
    assertEquals(archivedServed.status, 200)
    assertEquals(await archivedServed.text(), 'archived screenshot')
    assertEquals((await app.request('/api/media?chatId=other&path=uploads%2Farchived%2Fabc123def456-shot.png')).status, 404)
    const otherUpload = await app.request(`/api/media?chatId=other&path=${encodeURIComponent(upload.path)}`)
    assertEquals(otherUpload.status, 404)
    assertEquals(await (await app.request('/api/media?chatId=child&path=image.txt')).text(), 'folder image')
    assertEquals(await (await app.request('/api/media?chatId=other&path=image.txt')).text(), 'other image')
    await writeFile(join(sessionWorkspacePath(workspace, 'web:owner'), 'main-only.txt'), 'private file')
    assertEquals((await app.request('/api/media?chatId=child&path=main-only.txt')).status, 404)
    const nonUploadPrivateFile = join(sessionWorkspacePath(workspace, 'web:owner'), 'main-only.txt')
    assertEquals((await app.request(`/api/media?chatId=child&path=${encodeURIComponent(nonUploadPrivateFile)}`)).status, 404)
    const absoluteFolderFile = await app.request(`/api/media?chatId=child&path=${encodeURIComponent(join(folder, 'image.txt'))}&download=1`)
    assertEquals(absoluteFolderFile.status, 200)
    assertEquals(await absoluteFolderFile.text(), 'folder image')
    assert.match(absoluteFolderFile.headers.get('Content-Disposition')!, /^attachment;/)
    assertEquals((await app.request(`/api/media?chatId=child&path=${encodeURIComponent(join(otherFolder, 'image.txt'))}`)).status, 404)
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('folder upload and media reject unavailable and remote workdirs without local fallback', async () => {
  const workspace = await createTempWorkspace()
  const { app, channel } = await createWebApp(
    workspace,
    (sessionId) => sessionId === 'web:unsent-fork' ? undefined : ({
      sessionId,
      workdir: { ...localFolderWorkdirRef('missing'), nodeId: sessionId === 'web:remote' ? 'remote' : 'local', displayPathSnapshot: workspace },
    }),
    (ref) => ({
      node: 'online',
      workdir: { online: ref.nodeId === 'remote', path: workspace },
    }),
  )
  try {
    for (const chatId of ['missing', 'remote']) {
      const form = new FormData()
      form.set('chatId', chatId)
      form.set('file', new File(['not written'], 'attachment.txt'))
      assertEquals((await app.request('/api/chat/upload', { method: 'POST', body: form })).status, chatId === 'remote' ? 400 : 409)
      assertEquals((await app.request(`/api/media?chatId=${chatId}&path=file.txt`)).status, 404)
      assertEquals(existsSync(sessionWorkspacePath(workspace, `web:${chatId}`)), false)
      const forkForm = new FormData()
      forkForm.set('chatId', 'unsent-fork')
      forkForm.set('parentSessionId', `web:${chatId}`)
      forkForm.set('file', new File(['not written'], 'attachment.txt'))
      assertEquals((await app.request('/api/chat/upload', { method: 'POST', body: forkForm })).status, chatId === 'remote' ? 400 : 409)
      assertEquals(existsSync(sessionWorkspacePath(workspace, 'web:unsent-fork')), false)
    }
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('web media rejects missing identity, outside absolute paths, and traversal without path leaks', async () => {
  const workspace = await createTempWorkspace()
  const outside = join(workspace, 'outside.txt')
  await writeFile(outside, 'outside')
  const { app, channel } = await createWebApp(workspace)
  try {
    const requests = [
      `/api/media?path=${encodeURIComponent('uploads/file.txt')}`,
      `/api/media?chatId=chat-a&path=${encodeURIComponent(outside)}`,
      `/api/media?chatId=chat-a&path=${encodeURIComponent('../outside.txt')}`,
    ]

    for (const request of requests) {
      const response = await app.request(request)
      assertEquals(response.status, request.includes('chatId=') ? 404 : 400)
      const body = await response.text()
      assertEquals(body.includes(workspace), false)
      assertEquals(body.includes(outside), false)
      assert(body.includes('error'))
    }
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('web media rejects links that escape the session workdir', async () => {
  const workspace = await createTempWorkspace()
  const sessionRoot = sessionWorkspacePath(workspace, 'web:chat-a')
  const outsideDir = join(workspace, 'outside')
  await mkdir(sessionRoot, { recursive: true })
  await mkdir(join(sessionRoot, 'uploads'))
  await mkdir(outsideDir)
  await writeFile(join(outsideDir, 'secret.txt'), 'outside')
  await symlink(
    outsideDir,
    join(sessionRoot, 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  await symlink(
    outsideDir,
    join(sessionRoot, 'uploads', 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )

  const { app, channel } = await createWebApp(workspace)
  try {
    const response = await app.request(
      '/api/media?chatId=chat-a&path=linked%2Fsecret.txt',
    )
    assertEquals(response.status, 404)
    const body = await response.text()
    assertEquals(body.includes(workspace), false)
    assertEquals(body.includes(outsideDir), false)
    const privateEscape = join(sessionRoot, 'uploads', 'linked', 'secret.txt')
    assertEquals((await app.request(`/api/media?chatId=chat-a&path=${encodeURIComponent(privateEscape)}`)).status, 404)
    const workdirEscape = join(sessionRoot, 'linked', 'secret.txt')
    assertEquals((await app.request(`/api/media?chatId=chat-a&path=${encodeURIComponent(workdirEscape)}`)).status, 404)
    assertEquals((await app.request('/api/chat/uploads/linked/secret.txt?chatId=chat-a')).status, 404)
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('HTML Canvas maps only authorized workdir files, not single-file private uploads', async t => {
  const workspace = await createTempWorkspace()
  t.after(() => rm(workspace, { recursive: true }))
  const folder = join(workspace, 'project')
  const uploads = join(sessionWorkspacePath(workspace, 'web:owner'), 'uploads')
  await mkdir(folder)
  await mkdir(uploads, { recursive: true })
  await writeFile(join(folder, '探针 #2.HTM'), '<p>local</p>')
  await writeFile(join(uploads, 'paper.html'), '<p>private</p>')
  const { app, channel } = await createWebApp(workspace, sessionId => ({
    sessionId, folderId: 'f', workdir: localFolderWorkdirRef('f'),
  }), () => ({ node: 'online', workdir: { online: true, path: folder } }))
  t.after(() => channel.stop())
  const head = (path: string) => app.request(`/api/media?canvas=1&chatId=owner&path=${encodeURIComponent(path)}`, { method: 'HEAD' })
  const local = await head(join(folder, '探针 #2.HTM'))
  assert.equal(local.headers.get('Access-Control-Expose-Headers'), 'X-Shadow-Canvas-File')
  assert.deepEqual(JSON.parse(decodeURIComponent(local.headers.get('X-Shadow-Canvas-File')!)), { path: '探针 #2.HTM', folderId: 'f' })
  for (const path of ['uploads/paper.html', join(uploads, 'paper.html')]) {
    const upload = await head(path)
    assert.equal(upload.status, 200)
    assert.equal(upload.headers.get('X-Shadow-Canvas-File'), null)
  }
})

test('generated absolute workdir attachments use inherited ownership, not arbitrary sibling sessions', async () => {
  const workspace = await createTempWorkspace()
  const file = join(sessionWorkspacePath(workspace, 'web:owner'), 'runs', 'review notes', 'report.html')
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, '<html>Generated report</html>')
  const { app, channel } = await createWebApp(workspace, sessionId => ({
    sessionId, ...(sessionId === 'web:child' ? { workspaceRoot: 'web:owner' } : {}),
  }))
  try {
    for (const method of ['GET', 'HEAD']) {
      const response = await app.request(`/api/media?chatId=child&path=${encodeURIComponent(file)}&download=1`, { method })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('Content-Disposition')!, /^attachment;/)
      assert.equal(await response.text(), method === 'HEAD' ? '' : '<html>Generated report</html>')
    }
    const upload = join(sessionWorkspacePath(workspace, 'web:owner'), 'uploads', 'report.htm')
    await mkdir(join(upload, '..'), { recursive: true })
    await writeFile(upload, '<p>uploaded</p>')
    for (const path of [upload, 'uploads/report.htm']) {
      const metadata = await app.request(`/api/media?chatId=child&canvas=1&path=${encodeURIComponent(path)}`, { method: 'HEAD' })
      assert.deepEqual(JSON.parse(decodeURIComponent(metadata.headers.get('X-Shadow-Canvas-File')!)), {
        attachment: true, path: 'uploads/report.htm',
      })
    }
    for (const path of [file, 'runs/review notes/report.html']) {
      const metadata = await app.request(`/api/media?chatId=child&canvas=1&path=${encodeURIComponent(path)}`, { method: 'HEAD' })
      assert.deepEqual(JSON.parse(decodeURIComponent(metadata.headers.get('X-Shadow-Canvas-File')!)), {
        sessionWorkspace: true, path: 'runs/review notes/report.html',
      })
      assert.equal(await metadata.text(), '')
    }
    assert.equal((await app.request(`/api/media?chatId=sibling&canvas=1&path=${encodeURIComponent(file)}`, { method: 'HEAD' })).status, 404)
    assert.equal((await app.request(`/api/media?chatId=sibling&path=${encodeURIComponent(file)}`)).status, 404)
    assert.equal((await app.request(`/api/media?sessionId=web%3Achild&path=${encodeURIComponent(file)}`)).status, 404)
    const ranged = await app.request(`/api/media?chatId=child&path=${encodeURIComponent(file)}`, { headers: { Range: 'bytes=0-5' } })
    assert.equal(ranged.status, 206)
    assert.equal(await ranged.text(), '<html>')
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('SNS logical session media uses inherited private uploads, not capability workdirs or other sessions', async () => {
  const workspace = await createTempWorkspace()
  const sessionId = 'bot:project-a:bot-a:qq:group%3A123'
  const owner = sessionWorkspacePath(workspace, 'qq:owner')
  const sibling = sessionWorkspacePath(workspace, 'qq:sibling')
  const folder = join(workspace, 'folder')
  for (const root of [owner, sibling, folder]) await mkdir(join(root, 'uploads'), { recursive: true })
  await writeFile(join(owner, 'uploads', '视频.mp4'), '0123456789')
  await writeFile(join(owner, 'private.txt'), 'not an upload')
  await writeFile(join(sibling, 'uploads', 'other.mp4'), 'other session')
  await writeFile(join(folder, 'uploads', '视频.mp4'), 'workdir decoy')
  await writeFile(join(folder, 'workdir.txt'), 'workdir file')
  const { app, channel } = await createWebApp(workspace, id =>
    [sessionId, 'qq:legacy'].includes(id) ? {
      sessionId: id, workspaceRoot: 'qq:owner', workdir: localFolderWorkdirRef('folder'),
    } : null, () => ({
      node: 'online', workdir: { online: true, path: folder },
    }))
  const url = (path: string, id = sessionId) =>
    `/api/media?sessionId=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`
  try {
    for (const id of [sessionId, 'qq:legacy']) {
      for (const path of ['uploads/视频.mp4', 'uploads\\视频.mp4', join(owner, 'uploads', '视频.mp4')]) {
        // Backslashes represent path separators only on Windows.
        if (path.includes('\\') && process.platform !== 'win32') continue
        const response = await app.request(url(path, id), { headers: { Range: 'bytes=1-3' } })
        assert.equal(response.status, 206)
        assert.equal(response.headers.get('Content-Type'), 'video/mp4')
        assert.equal(await response.text(), '123')
      }
    }
    const head = await app.request(`${url('uploads/视频.mp4')}&download=1`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('Content-Length'), '10')
    assert.match(head.headers.get('Content-Disposition')!, /^attachment;.*filename\*=UTF-8''%E8%A7%86%E9%A2%91.mp4$/)
    assert.equal(await head.text(), '')
    for (const path of [
      'workdir.txt', 'private.txt', 'uploads/../private.txt', '../qq_sibling/uploads/other.mp4',
      join(sibling, 'uploads', 'other.mp4'), join(folder, 'uploads', '视频.mp4'),
      'uploads/missing.mp4', 'uploads', 'uploads/\0invalid',
    ]) assert.equal((await app.request(url(path))).status, 404, path)
    for (const id of ['qq:unknown', 'bot:project-b:bot-a:qq:group%3A123', '__proto__']) {
      assert.equal((await app.request(url(join(owner, 'uploads', '视频.mp4'), id))).status, 404)
    }
    for (const query of ['chatId=a&sessionId=', 'chatId=&sessionId=qq%3Alegacy', 'chatId=a&sessionId=qq%3Alegacy', 'sessionId=']) {
      assert.equal((await app.request(`/api/media?${query}&path=uploads/file.mp4`)).status, 400)
    }
    await symlink(sibling, join(owner, 'uploads', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await app.request(url('uploads/linked/uploads/other.mp4'))).status, 404)
    await rm(join(owner, 'uploads'), { recursive: true })
    await symlink(join(sibling, 'uploads'), join(owner, 'uploads'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await app.request(url('uploads/other.mp4'))).status, 404)
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('session media and legacy upload serving retain gateway authentication and GET/HEAD folder checks', async () => {
  const workspace = await createTempWorkspace()
  const root = sessionWorkspacePath(workspace, 'qq:chat')
  await mkdir(join(root, 'uploads'), { recursive: true })
  await writeFile(join(root, 'uploads', 'clip.webm'), 'video')
  const app = new Hono()
  registerGatewayRoutes(app, [], { launchCredential: 'media-test-credential' })
  const checked: string[] = []
  let denied = false
  const channel = new WebChannel(new Bus(), { authorize: () => true, workspace, sessionManager: {
    getSessionState: (id: string) => id === 'qq:chat' || id === 'web:chat'
      ? { sessionId: id, workspaceRoot: 'qq:chat' } : null,
    assertFolderAccess: (id: string) => {
      checked.push(id)
      if (denied) throw new FolderError('folder_unavailable', 'Folder unavailable', 409)
    },
  } as unknown as SessionManager })
  await channel.start(app)
  const headers = { Authorization: 'Bearer media-test-credential' }
  try {
    for (const [url, id] of [
      ['/api/media?sessionId=qq%3Achat&path=uploads%2Fclip.webm', 'qq:chat'],
      ['/api/media?chatId=chat&path=uploads%2Fclip.webm', 'web:chat'],
      ['/api/chat/uploads/clip.webm?chatId=chat', 'web:chat'],
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const count = checked.length
        assert.equal((await app.request(url, { method })).status, 401)
        assert.equal(checked.length, count)
        const response = await app.request(url, { method, headers })
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('Content-Length'), '5')
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), null)
        assert.equal(await response.text(), method === 'HEAD' ? '' : 'video')
        assert.equal(checked.at(-1), id)
        denied = true
        assert.equal((await app.request(url, { method, headers })).status, 409)
        denied = false
      }
      const range = await app.request(`${url}&download=1`, { headers: { ...headers, Range: 'bytes=1-2' } })
      assert.equal(range.status, 206)
      assert.match(range.headers.get('Content-Disposition')!, /^attachment;/)
      assert.equal(await range.text(), 'id')
    }
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})

test('explicit session media refuses remote and unavailable workdirs even when private uploads exist', async () => {
  const workspace = await createTempWorkspace()
  const { app, channel } = await createWebApp(workspace, sessionId => ({
    sessionId,
    workdir: { ...localFolderWorkdirRef('missing'), nodeId: sessionId === 'qq:remote' ? 'remote' : 'local' },
  }), ref => ({
    node: 'online', workdir: { online: ref.nodeId === 'remote', path: workspace },
  }))
  try {
    for (const sessionId of ['qq:remote', 'qq:missing']) {
      const root = sessionWorkspacePath(workspace, sessionId)
      await mkdir(join(root, 'uploads'), { recursive: true })
      await writeFile(join(root, 'uploads', 'clip.mp4'), 'not served')
      for (const method of ['GET', 'HEAD']) {
        assert.equal((await app.request(`/api/media?sessionId=${encodeURIComponent(sessionId)}&path=uploads%2Fclip.mp4`, { method })).status, 404)
      }
    }
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true })
  }
})


test('web chat context rejects missing IDs before reading context and preserves existing sessions', async () => {
  const app = new Hono()
  const reads: string[] = []
  const channel = new WebChannel(new Bus(), { authorize: () => true, sessionManager: {
    getSessionState: (id: string) => id === 'web:existing' ? { sessionId: id } : null,
    getContext: async ({ sessionId }: { sessionId: string }) => { reads.push(sessionId); return { systemPrompt: 'Existing prompt', tools: [] } },
    getHistory: async () => ({ messages: [{ role: 'user', content: 'Existing history' }] }),
    getCommandResults: async () => [], getYieldRecords: async () => [],
  } as unknown as SessionManager })
  await channel.start(app)
  try {
    for (const id of ['unknown', 'deleted', 'other-project']) {
      const response = await app.request(`/api/chat/session?chatId=${id}`)
      assert.equal(response.status, 404)
      assert.deepEqual(await response.json(), { error: 'session_not_found' })
    }
    assert.deepEqual(reads, [])
    const response = await app.request('/api/chat/session?chatId=existing')
    assert.equal(response.status, 200)
    assert.equal((await response.json()).systemPrompt, 'Existing prompt')
    assert.deepEqual(reads, ['web:existing'])
  } finally { await channel.stop() }
})


test('chat session response includes segment navigation without another history read', async () => {
  const app = new Hono()
  let historyReads = 0
  let state = { sessionId: 'web:segmented', segmentIndex: 2 }
  const history = [{ role: 'user', content: 'History' }]
  const tools = [{ name: 'read', description: 'Read' }]
  const channel = new WebChannel(new Bus(), { authorize: () => true, sessionManager: {
    getSessionState: () => state,
    getContext: async () => ({ systemPrompt: 'Prompt', tools }),
    getHistory: async () => { historyReads++; return { messages: history } },
    getCommandResults: async () => ['command'], getYieldRecords: async () => ['decision'],
  } as unknown as SessionManager })
  await channel.start(app)
  try {
    for (const index of [2, 0]) {
      state = { ...state, segmentIndex: index }
      const response = await app.request('/api/chat/session?chatId=segmented')
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.deepEqual(body, { chatId: 'segmented', systemPrompt: 'Prompt', history, tools,
        commandResults: ['command'], decisionRecords: ['decision'], segmentIndex: index,
        currentPhysicalId: physicalSessionId(state),
        previousPhysicalId: index ? physicalSessionId(state, index - 1) : null })
    }
    assert.equal(historyReads, 2)
  } finally { await channel.stop() }
})


test('chat history conditional reads validate all response fields and never hide deletion', async () => {
  const app = new Hono()
  let exists = true
  let prompt = 'Prompt'
  let history = [{ role: 'user', content: 'History' }]
  let commands: string[] = []
  let decisions: string[] = []
  let tools: string[] = []
  let segmentIndex = 0
  const channel = new WebChannel(new Bus(), { authorize: () => true, sessionManager: {
    getSessionState: () => exists ? { sessionId: 'web:cached', segmentIndex } : null,
    getContext: async () => ({ systemPrompt: prompt, tools }),
    getHistory: async () => ({ messages: history }),
    getCommandResults: async () => commands, getYieldRecords: async () => decisions,
  } as unknown as SessionManager })
  await channel.start(app)
  const read = (etag?: string) => app.request('/api/chat/session?chatId=cached', {
    headers: etag ? { 'If-None-Match': etag } : {},
  })
  try {
    let response = await read()
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-cache')
    let etag = response.headers.get('etag')!
    assert.ok(etag)
    const unchanged = await read(etag)
    assert.equal(unchanged.status, 304)
    assert.equal(await unchanged.text(), '')
    assert.equal((await read(`"other", W/${etag}`)).status, 304)
    for (const change of [
      () => { history = [{ role: 'user', content: 'Edited history of the same length' }] },
      () => { prompt = 'Changed context' },
      () => { tools = ['read'] },
      () => { commands = ['command'] },
      () => { decisions = ['decision'] },
      () => { segmentIndex = 1 },
    ]) {
      change()
      response = await read(etag)
      assert.equal(response.status, 200)
      assert.notEqual(response.headers.get('etag'), etag)
      etag = response.headers.get('etag')!
      assert.equal((await read(etag)).status, 304)
    }
    exists = false
    assert.equal((await read(etag)).status, 404)
  } finally { await channel.stop() }
})


test('history append validates complete old prefix and metadata, not client counts', async () => {
  const app = new Hono()
  let history = [{ role: 'user', content: 'x'.repeat(100_000) }]
  let systemPrompt = 'prompt'
  let segmentIndex = 0
  let commands: string[] = []
  let decisions: string[] = []
  const channel = new WebChannel(new Bus(), { authorize: () => true, sessionManager: {
    getSessionState: () => ({ sessionId: 'web:delta', segmentIndex }),
    getContext: async () => ({ systemPrompt, tools: [] }),
    getHistory: async () => ({ messages: history }),
    getCommandResults: async () => commands, getYieldRecords: async () => decisions,
  } as unknown as SessionManager })
  await channel.start(app)
  const read = (revision = '', count = '1') => app.request(`/api/chat/session?chatId=delta&snapshot=${revision}&historyCount=${count}`)
  try {
    const initial = await (await read()).json()
    assert.ok((await (await read(initial.revision, '999')).json()).data, 'unchanged revision does not excuse a mismatched count')
    history.push({ role: 'system', content: 'inserted context' }, { role: 'assistant', content: 'answer' })
    const response = await app.request(`/api/chat/session?chatId=delta&snapshot=${initial.revision}&historyCount=1&historyRevision=${initial.historyRevision}`)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const wire = await response.text()
    const append = JSON.parse(wire)
    assert.deepEqual(append.delta.history, history.slice(1))
    assert.ok(wire.length < JSON.stringify(initial).length / 50, 'growing history sends only suffix and bounded validators')
    for (const count of ['-1', '1.0', '01', '9007199254740992', '999', '0']) {
      assert.ok((await (await read(initial.revision, count)).json()).data)
    }
    for (const change of [
      () => { history[0] = { role: 'user', content: 'edited' } },
      () => { systemPrompt = 'changed' },
      () => { commands = ['command'] },
      () => { decisions = ['decision'] },
      () => { segmentIndex++ },
      () => { history = [] },
    ]) {
      const base = await (await read()).json()
      const count = String(history.length)
      change()
      assert.ok((await (await read(base.revision, count)).json()).data, 'changed base falls back to full')
    }
  } finally { await channel.stop() }
})

test('history block reuse requires exact hash/count and bounded offset', async () => {
  const app = new Hono()
  const original = [{ role: 'user', content: 'original' }]
  let history = [...original]
  let systemPrompt = 'old'
  const channel = new WebChannel(new Bus(), { authorize: () => true, sessionManager: {
    getSessionState: () => ({ sessionId: 'web:block', segmentIndex: 0 }),
    getContext: async () => ({ systemPrompt, tools: [] }),
    getHistory: async () => ({ messages: history }),
    getCommandResults: async () => [], getYieldRecords: async () => [],
  } as unknown as SessionManager })
  await channel.start(app)
  const read = async (params: Record<string, string>) => (await app.request('/api/chat/session?' + new URLSearchParams({ chatId: 'block', ...params }))).json()
  try {
    const base = await read({ snapshot: '' })
    const params = { snapshot: base.revision, historyRevision: base.historyRevision, historyCount: '1' }
    assert.match(base.metadataVersions.systemPrompt, /^[a-f0-9]{64}$/)
    const versions = Object.fromEntries(Object.entries(base.metadataVersions).map(([key, value]) => [`${key}Revision`, String(value)]))
    history.push({ role: 'assistant', content: 'small append' })
    const omitted = await read({ ...params, ...versions })
    assert.deepEqual(omitted.delta.metadataPatch, {})
    assert.deepEqual(omitted.metadataVersions, base.metadataVersions)
    assert.equal(Object.keys((await read(params)).delta.metadataPatch).length, 4, 'missing validators replace all fields')
    assert.deepEqual(Object.keys((await read({ ...params, ...versions, toolsRevision: 'invalid' })).delta.metadataPatch), ['tools'])
    systemPrompt = 'new'
    const changed = await read({ ...params, ...versions })
    assert.deepEqual(changed.delta.metadataPatch, { systemPrompt: 'new' })
    assert.notEqual(changed.metadataVersions.systemPrompt, base.metadataVersions.systemPrompt)
    history = [...Array.from({ length: 16 }, () => ({ role: 'system', content: 'leading' })), ...original, { role: 'assistant', content: 'suffix' }]
    const delta = await read(params)
    assert.equal(delta.delta.historyOffset, 16)
    assert.equal(delta.delta.leadingHistory.length, 16)
    assert.deepEqual(delta.delta.history, history.slice(17))
    for (const patch of [
      { historyCount: '-1' }, { historyCount: '01' }, { historyCount: '9007199254740992' },
      { historyCount: '999' }, { historyRevision: 'invalid' }, { historyRevision: 'a'.repeat(64) },
      { snapshot: 'invalid' },
    ]) assert.ok((await read({ ...params, ...patch })).data, 'invalid validator falls back to full')
    history.unshift({ role: 'system', content: 'beyond bound' })
    assert.ok((await read(params)).data, 'offset 17 is outside bounded reuse')
  } finally { await channel.stop() }
})


test('remote session images stay in Main uploads, preview safely and reach multimodal input', async () => {
  const workspace = await createTempWorkspace()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const { app, channel } = await createWebApp(workspace, sessionId => ({
    sessionId, workdir: { version: 2, nodeId: 'child', workdirId: 'opaque', displayPathSnapshot: 'Z:\\private\\child' },
  }), () => ({ node: 'online', workdir: { online: true, path: 'Z:\\private\\child' } }))
  const messages: ChatMessage[] = []
  channel.setReceiver(async message => {
    const input = channelMessageInput(message)
    assert.equal(input.kind, 'message')
    if (input.kind === 'message') messages.push(await buildUserChatMessage(input, workspace, sessionWorkspacePath(workspace, `web:${message.chatId}`)))
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })
  const send = (media: string[]) => app.request('/api/chat/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: 'remote', content: 'Describe fixture', media }) })
  try {
    const form = new FormData()
    form.set('chatId', 'remote')
    // Native clipboard files can have no extension/MIME. Bytes determine the saved image format.
    form.set('file', new File([png], 'clipboard'))
    const uploaded = await app.request('/api/chat/upload', { method: 'POST', body: form })
    assert.equal(uploaded.status, 200)
    const { path } = await uploaded.json()
    assert.equal(path.startsWith(join(sessionWorkspacePath(workspace, 'web:remote'), 'uploads')), true)
    assert.equal(path.endsWith('.png'), true)
    for (const method of ['GET', 'HEAD']) {
      for (const url of [
        `/api/media?chatId=remote&path=${encodeURIComponent(path)}`,
        `/api/media?sessionId=web:remote&path=${encodeURIComponent(path)}`,
        `/api/chat/uploads/${basename(path)}?chatId=remote`,
      ]) assert.equal((await app.request(url, { method })).status, 200, url)
    }
    assert.equal((await send([path])).status, 200)
    assert.ok(Array.isArray(messages[0].content) && messages[0].content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/')))
    const other = join(sessionWorkspacePath(workspace, 'web:other'), 'uploads', 'other.png')
    const arbitrary = join(workspace, 'arbitrary.png')
    await mkdir(join(sessionWorkspacePath(workspace, 'web:other'), 'uploads'), { recursive: true })
    await writeFile(other, png)
    await writeFile(arbitrary, png)
    const link = join(sessionWorkspacePath(workspace, 'web:remote'), 'uploads', 'link.png')
    await symlink(arbitrary, link)
    for (const forbidden of [other, arbitrary, 'child.png', 'Z:\\private\\child\\image.png', link, 'data:image/png;base64,' + png.toString('base64')]) {
      assert.equal((await send([forbidden])).status, 403, forbidden)
      assert.equal((await app.request(`/api/media?chatId=remote&path=${encodeURIComponent(forbidden)}`)).status,
        forbidden.startsWith('data:') ? 404 : 503, 'Child previews require an executor; admission remains Main-upload-only')
    }
    assert.equal(messages.length, 1)
    for (const file of [new File(['text'], 'note.txt'), new File(['fake'], 'fake.png', { type: 'image/png' })]) {
      const invalid = new FormData()
      invalid.set('chatId', 'remote'); invalid.set('file', file)
      assert.equal((await app.request('/api/chat/upload', { method: 'POST', body: invalid })).status, 400)
    }
  } finally { await channel.stop(); await rm(workspace, { recursive: true }) }
})


test('history gzip negotiates encoding without changing validators, snapshots or access failures', async () => {
  const app = new Hono()
  let exists = true
  let authorized = true
  // Deterministic high-entropy bytes resemble image base64 rather than an
  // unrealistically compressible repeated-character image fixture.
  const image = Buffer.alloc(128 * 1024)
  let seed = 0x12345678
  for (let i = 0; i < image.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5
    image[i] = seed & 255
  }
  const history = [{ role: 'tool', content: [{ type: 'image_url', image_url: {
    url: 'data:image/png;base64,' + image.toString('base64'),
  } }] }]
  const channel = new WebChannel(new Bus(), { authorize: () => authorized, sessionManager: {
    getSessionState: () => exists ? { sessionId: 'web:gzip-history', segmentIndex: 0 } : null,
    getContext: async () => ({ systemPrompt: 'Prompt', tools: [] }),
    getHistory: async () => ({ messages: history }),
    getCommandResults: async () => [], getYieldRecords: async () => [],
  } as unknown as SessionManager })
  await channel.start(app)
  const read = (encoding?: string, query = '', etag?: string) => app.request('/api/chat/session?chatId=gzip-history' + query, {
    headers: { ...(encoding ? { 'Accept-Encoding': encoding } : {}), ...(etag ? { 'If-None-Match': etag } : {}) },
  })
  const decode = async (response: Response) => {
    const bytes = Buffer.from(await response.arrayBuffer())
    return { bytes, text: response.headers.get('Content-Encoding') === 'gzip' ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8') }
  }
  try {
    const plain = await read()
    const etag = plain.headers.get('ETag')!
    const expected = await plain.text()
    assert.equal(plain.headers.get('Content-Encoding'), null)
    const compressed = await read('br, gzip;q=0.8, deflate;q=0.5')
    assert.equal(compressed.status, 200)
    assert.equal(compressed.headers.get('Content-Encoding'), 'gzip')
    assert.match(compressed.headers.get('Vary')!, /Accept-Encoding/i)
    assert.equal(compressed.headers.get('ETag'), `W/${etag}`)
    assert.equal(compressed.headers.get('Cache-Control'), 'private, no-cache')
    const decoded = await decode(compressed)
    assert.equal(decoded.text, expected, 'compression must preserve exact JSON bytes')
    assert.ok(decoded.bytes.length < Buffer.byteLength(expected) * 0.85, 'realistic base64 still benefits from transfer compression')
    for (const encoding of ['identity', 'gzip;q=0, *;q=1']) {
      const denied = await read(encoding)
      assert.equal(denied.headers.get('Content-Encoding'), null)
      assert.equal(await denied.text(), expected)
    }
    const unchanged = await read('gzip', '', `W/${etag}`)
    assert.equal(unchanged.status, 304)
    assert.equal(await unchanged.text(), '')
    const initial = await decode(await read('gzip', '&snapshot='))
    const snapshot = JSON.parse(initial.text)
    assert.deepEqual(snapshot.data.history, history)
    const delta = await read('gzip', '&snapshot=' + snapshot.revision + '&historyCount=1')
    assert.equal(delta.headers.get('Cache-Control'), 'no-store')
    assert.deepEqual(JSON.parse((await decode(delta)).text), { revision: snapshot.revision, unchanged: true })
    exists = false
    const missing = await read('gzip', '&snapshot=' + snapshot.revision)
    assert.equal(missing.status, 404)
    assert.equal(JSON.parse((await decode(missing)).text).error, 'session_not_found')
    authorized = false
    const blocked = await read('gzip')
    assert.equal(blocked.status, 401)
    assert.deepEqual(await blocked.json(), { error: 'unauthorized' })
    assert.equal(blocked.headers.get('Content-Encoding'), null, 'authorization guard precedes history middleware')
  } finally { await channel.stop() }
})


test('HTTP history null omission shares full, delta and revision projection', async () => {
  const app = new Hono()
  const tool = { id: 'call', type: 'function', function: { name: 'read', arguments: '{"value":null}' } }
  let history: Record<string, unknown>[] = [{ role: 'assistant', content: null, reasoning_content: null, reasoning_text: null, tool_calls: [tool] }]
  const channel = new WebChannel(new Bus(), { authorize: () => true, sessionManager: {
    getSessionState: () => ({ sessionId: 'web:nulls', segmentIndex: 0 }),
    getContext: async () => ({ systemPrompt: '', tools: [] }),
    getHistory: async () => ({ messages: history }),
    getCommandResults: async () => [], getYieldRecords: async () => [],
  } as unknown as SessionManager })
  await channel.start(app)
  const read = async (query = '') => (await app.request(`/api/chat/session?chatId=nulls${query}`)).json()
  try {
    const full = await read('&snapshot=')
    assert.deepEqual(full.data.history, [{ role: 'assistant', tool_calls: [tool] }])
    assert.deepEqual((await read()).history, full.data.history)
    assert.equal(history[0].content, null, 'store/provider message is untouched')
    history = [{ role: 'assistant', tool_calls: [tool] }]
    assert.deepEqual(await read(`&snapshot=${full.revision}&historyCount=1`), { revision: full.revision, unchanged: true })
    assert.equal((await read('&snapshot=')).historyRevision, full.historyRevision)
    history.push({ role: 'tool', content: '{"value":null}', reasoning_text: null })
    const delta = await read(`&snapshot=${full.revision}&historyCount=1&historyRevision=${full.historyRevision}`)
    assert.deepEqual(delta.delta.history, [{ role: 'tool', content: '{"value":null}' }])
    const fresh = await read('&snapshot=')
    assert.equal(delta.revision, fresh.revision)
    assert.equal(delta.historyRevision, fresh.historyRevision)
    assert.deepEqual([...full.data.history, ...delta.delta.history], fresh.data.history)
    history[0] = { role: 'assistant', content: 'old text', tool_calls: [tool] }
    const withText = await read('&snapshot=')
    history[0].content = null
    const cleared = await read(`&snapshot=${withText.revision}&historyCount=2&historyRevision=${withText.historyRevision}`)
    assert.ok(cleared.data, 'clearing an existing field replaces full messages, never field-merges')
    assert.equal('content' in cleared.data.history[0], false)
  } finally { await channel.stop() }
})


test('remote workdir images use registered read executor, not Main paths', async () => {
  const workspace = await createTempWorkspace()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const calls: string[] = []
  let authorized = true
  let folderAllowed = true
  let readAllowed = true
  let executorAvailable = true
  let failure: string | undefined
  const manager = {
    getSessionState: (sessionId: string) => ({ sessionId, workdir: { version: 2, nodeId: 'child', workdirId: 'registered' } }),
    assertFolderAccess: () => { if (!folderAllowed) throw new FolderError('denied', 'denied', 404) },
    workdirLookup: (_ref: unknown, operation?: string) => ({ node: 'online', workdir: { online: operation !== 'filesystem.read' || readAllowed } }),
    get remoteExecutor() {
      return executorAvailable ? {
        async *execute(request: import('../execution/contracts.ts').ExecutionRequestV2, signal: AbortSignal) {
          assert.equal(signal.aborted, false)
          assert.equal(request.nodeId, 'child')
          assert.equal(request.workdirId, 'registered')
          assert.equal(request.sessionId, 'web:remote')
          assert.equal(request.operation, 'filesystem.read')
          const args = request.args as { path: string; kind: string }
          assert.equal(args.kind, 'image')
          calls.push(args.path)
          if (!failure) yield { type: 'stdout', chunk: 'data:image/png;base64,' + png.toString('base64') }
          yield { type: failure ? 'failed' : 'completed', receipt: { version: 1, jobId: request.jobId, nodeId: 'child', state: failure ? 'failed' : 'completed', finishedAt: new Date().toISOString(), ...(failure ? { reason: { code: failure, message: 'fixture', retryable: false } } : {}) } }
        },
      } : undefined
    },
  } as unknown as SessionManager
  const channel = new WebChannel(new Bus(), { workspace, authorize: () => authorized, sessionManager: manager })
  const app = new Hono()
  await channel.start(app)
  const request = (path: string, method = 'GET', selector = 'chatId=remote') => app.request(`/api/media?${selector}&path=${encodeURIComponent(path)}&download=1`, { method })
  try {
    for (const path of ['outputs/image.png', 'Z:\\private\\child\\image.png']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await request(path, method)
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('content-type'), 'image/png')
        assert.equal(response.headers.get('content-length'), String(png.length))
        assert.match(response.headers.get('content-disposition')!, /^attachment; filename="image.png"/)
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
        assert.equal(response.headers.get('cache-control'), 'no-store')
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : png)
      }
    }
    const count = calls.length
    for (const path of ['../image.png', '..\\image.png', 'note.txt']) assert.equal((await request(path)).status, 404)
    assert.equal((await request('image.png', 'GET', 'sessionId=web%3Aremote')).status, 404)
    authorized = false
    assert.equal((await request('image.png')).status, 401)
    authorized = true
    folderAllowed = false
    assert.equal((await request('image.png')).status, 404)
    folderAllowed = true
    readAllowed = false
    assert.equal((await request('image.png')).status, 404)
    readAllowed = true
    executorAvailable = false
    assert.equal((await request('image.png')).status, 503)
    executorAvailable = true
    assert.equal(calls.length, count)
    for (const [code, status] of [['file-not-found', 404], ['path-denied', 400], ['node-offline', 503]] as const) {
      failure = code
      assert.equal((await request('image.png')).status, status)
    }
  } finally { await channel.stop(); await rm(workspace, { recursive: true }) }
})

for (const remote of [false, true]) test(`${remote ? 'remote' : 'local'} audio and video attachments use private Main uploads and range previews`, async () => {
  const workspace = await createTempWorkspace()
  const { app, channel } = await createWebApp(workspace, sessionId => ({
    sessionId, ...(remote ? { workdir: { version: 2 as const, nodeId: 'child', workdirId: 'opaque', displayPathSnapshot: 'Z:\\private' } } : {}),
  }), () => ({ node: 'online', workdir: { online: true, path: 'Z:\\private' } }))
  const received: string[][] = []
  channel.setReceiver(async message => {
    received.push(message.media ?? [])
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })
  const upload = (file: File) => {
    const body = new FormData()
    body.set('chatId', 'av'); body.set('file', file)
    return app.request('/api/chat/upload', { method: 'POST', body })
  }
  const send = (media: string[]) => app.request('/api/chat/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: 'av', media }),
  })
  try {
    const paths: string[] = []
    const root = join(sessionWorkspacePath(workspace, 'web:av'), 'uploads')
    for (const [name, bytes, mime] of [
      ['song.WAV', 'RIFF0000WAVEfmt ', 'audio/wav'], ['clip.mp4', '\0\0\0\x18ftypisom', 'video/mp4'],
    ]) {
      const response = await upload(new File([bytes], name))
      assert.equal(response.status, 200)
      const { path } = await response.json()
      paths.push(path)
      assert.equal(path, join(root, basename(path)))
      assert.equal((await app.request(`/api/media?chatId=other&path=${encodeURIComponent(path)}`)).status, 404)
      for (const url of [
        `/api/media?chatId=av&path=${encodeURIComponent(path)}`,
        `/api/media?sessionId=web:av&path=${encodeURIComponent(path)}`,
        `/api/chat/uploads/${basename(path)}?chatId=av`,
      ]) {
        assert.equal((await app.request(url, { method: 'HEAD' })).status, 200)
        const range = await app.request(url, { headers: { Range: 'bytes=0-3' } })
        assert.equal(range.status, 206)
        assert.equal(range.headers.get('Content-Type'), mime)
        assert.equal(await range.text(), bytes.slice(0, 4))
      }
    }
    assert.equal((await send(paths)).status, 200)
    assert.deepEqual(received, [paths])
    if (!remote) return
    assert.equal((await upload(new File(['not a video'], 'fake.mp4', { type: 'video/mp4' }))).status, 400)
    const raw = (name: string, body: string) => app.request(`/api/chat/upload?chatId=av&file=${name}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    })
    const streamed = await raw('song.wav', 'RIFF0000WAVEfmt ')
    assert.equal(streamed.status, 200)
    assert.equal(await readFile((await streamed.json()).path, 'utf8'), 'RIFF0000WAVEfmt ')
    assert.equal((await raw('fake.wav', 'text pretending to be audio')).status, 400)
    assert.equal((await raw('note.txt', 'RIFF0000WAVEfmt ')).status, 400)
    const other = join(sessionWorkspacePath(workspace, 'web:other'), 'uploads')
    await mkdir(other, { recursive: true })
    const outside = join(other, 'song.wav')
    await writeFile(outside, 'RIFF0000WAVEfmt ')
    const link = join(root, 'link.wav')
    await symlink(outside, link)
    await writeFile(join(root, 'fake.wav'), 'unrelated text')
    for (const forbidden of [outside, link, 'uploads/fake.wav', 'Z:\\private\\clip.mp4', 'uploads/../uploads/' + basename(paths[0])]) {
      assert.equal((await send([paths[1], forbidden])).status, 403)
      assert.equal((await app.request(`/api/media?chatId=av&path=${encodeURIComponent(forbidden)}`)).status, 404)
    }
    assert.equal(received.length, 1)
    assert.equal((await send([`uploads/${basename(paths[0])}`])).status, 200)
  } finally { await channel.stop(); await rm(workspace, { recursive: true }) }
})


test('direct Web MEDIA streams relative Child audio/video ranges without Main fallback', async () => {
  const { COPY_READ, COPY_CHUNK, executeCopyFilesystem } = await import('../execution/filesystem-copy.ts')
  const workspace = await createTempWorkspace()
  const child = join(workspace, 'child')
  const path = '.godot/look_c3a7/a2_supply.mp4'
  const bytes = Buffer.alloc(COPY_CHUNK + 5, 42)
  bytes.write('final', COPY_CHUNK)
  let allowed = true
  const actions: string[] = []
  const manager = {
    getSessionState: (sessionId: string) => ({ sessionId, workdir: { version: 2, nodeId: 'child', workdirId: 'registered' } }),
    assertFolderAccess: () => {},
    workdirLookup: (_ref: unknown, op?: string) => ({ node: 'online', workdir: { online: op !== COPY_READ || allowed } }),
    remoteExecutor: {
      async *execute(req: import('../execution/contracts.ts').ExecutionRequestV2, signal: AbortSignal) {
        assert.equal(req.operation, COPY_READ)
        assert.equal(req.workdirId, 'registered')
        actions.push((req.args as { action: string }).action)
        yield { type: 'stdout', chunk: await executeCopyFilesystem(child, 'test', req.operation, req.args, signal) }
        yield { type: 'completed', receipt: { state: 'completed' } }
      },
    },
  } as unknown as SessionManager
  const channel = new WebChannel(new Bus(), { workspace, authorize: () => true, sessionManager: manager })
  const app = new Hono()
  await channel.start(app)
  const url = (file = path, selector = 'chatId=remote') => `/api/media?${selector}&path=${encodeURIComponent(file)}`
  try {
    await mkdir(join(child, '.godot/look_c3a7'), { recursive: true })
    await writeFile(join(child, path), bytes)
    await writeFile(join(child, 'sound.wav'), 'audio')
    const head = await app.request(url(), { method: 'HEAD' })
    assert.equal(head.headers.get('content-length'), String(bytes.length))
    assert.equal(head.headers.get('content-type'), 'video/mp4')
    assert.deepEqual(actions, ['stat'])
    const range = await app.request(url(), { headers: { Range: 'bytes=-5' } })
    assert.equal(range.status, 206)
    assert.equal(range.headers.get('content-range'), `bytes ${COPY_CHUNK}-${bytes.length - 1}/${bytes.length}`)
    assert.equal(await range.text(), 'final')
    assert.equal((await app.request(url(), { headers: { Range: 'bytes=999999-' } })).status, 416)
    const full = await app.request(url(path.replaceAll('/', '\\')) + '&download=1')
    assert.match(full.headers.get('content-disposition')!, /^attachment/)
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes)
    assert.equal(await (await app.request(url('./sound.wav'))).text(), 'audio')
    const count = actions.length
    for (const file of ['../bad.mp4', 'uploads/fake.wav', '/absolute.mp4', 'C:\\file.mp4']) assert.equal((await app.request(url(file))).status, 404)
    assert.equal((await app.request(url(path, 'sessionId=web:remote'))).status, 404)
    allowed = false
    assert.equal((await app.request(url())).status, 404)
    assert.equal(actions.length, count)
  } finally { await channel.stop(); await rm(workspace, { recursive: true }) }
})
