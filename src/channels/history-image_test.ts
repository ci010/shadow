import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { modelMessages } from '../providers/message-content.ts'
import type { ChatMessage, ImageContentPart } from '../providers/provider.ts'
import { displayHistory, displayWindow, INITIAL_DISPLAY_BYTES } from '../sessions/display-images.ts'
import { SessionManager, type SessionManagerDeps } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import type { SessionStore } from '../sessions/session-store.ts'
import { readConversationSnapshot } from '../sessions/conversation-snapshot.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { newPhysicalSessionId, sessionWorkspacePath } from '../utils/paths.ts'
import { WebChannel } from './web.ts'
import { buildMediaParts } from '../agent/message-builder.ts'
import { MAX_IMAGE_BYTES } from '../utils/image-input.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const image: ImageContentPart = { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }
const sessionId = 'web:chat-photos'
const original = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
const name = 'web_00000000-0000-0000-0000-000000000001_photo.gif'
const upload = { name, sha256: createHash('sha256').update(original).digest('hex') }
const history: ChatMessage[] = [{ role: 'user', content: [image, { ...image, originalUpload: upload }] }]

test('only display externalizes images and the model never receives upload metadata', () => {
  const before = structuredClone(history)
  assert.doesNotMatch(JSON.stringify(modelMessages(history)), /originalUpload|photo.gif|shadow-image/)
  assert.match(JSON.stringify(modelMessages(history)), /data:image/)
  assert.doesNotMatch(JSON.stringify(displayHistory(history)), /originalUpload|photo.gif/)
  const display = displayHistory(history, 2)
  assert.doesNotMatch(JSON.stringify(display), /originalUpload|photo.gif|data:image/)
  assert.equal(JSON.stringify(display).match(/shadow-image:[0-9a-f]{64}:2/g)?.length, 2)
  assert.deepEqual(history, before)
})

test('recent byte limit preserves tool pairs, newest oversized row and explicit older HTTP offsets', () => {
  const rows: ChatMessage[] = [ { role: 'user', content: 'a'.repeat(INITIAL_DISPLAY_BYTES) }, { role: 'assistant', content: 'a' },
    { role: 'tool', content: [image] }, { role: 'user', content: 'abc' } ]
  assert.equal(displayWindow(rows, new URLSearchParams(), 'p', 0).start, 1)
  assert.equal(displayWindow(rows, new URLSearchParams('historyPhysicalId=p&historyFrom=0'), 'p', 0).start, 0)
  assert.equal(displayWindow([...rows].reverse(), new URLSearchParams(), 'p', 0).start, 3)
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) test(`${Store.name}: inline legacy and uploaded images resolve only in their own authorized history`, async () => {
  await withTempWorkspace(async workspace => {
    const store: SessionStore = new Store(join(workspace, 'sessions'))
    await store.init()
    const sessions = new SessionManager({ workspace, store, bus: new Bus(),
      agentTypes: { resolve: () => ({ name: 'general' }) },
      getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 999, temperature: 0 }),
    } as unknown as SessionManagerDeps)
    const app = new Hono()
    let allowed = true
    const web = new WebChannel(new Bus(), { workspace, sessionManager: sessions, authorize: () => allowed })
    try {
      const dir = join(sessionWorkspacePath(workspace, sessionId), 'uploads')
      await mkdir(dir, { recursive: true }); await writeFile(join(dir, name), original)
      for (const id of [sessionId, 'web:other']) {
        await store.saveState(id, { sessionId: id, segmentIndex: 1, physicalIdVersion: 2, mode: 'session', topic: 'Photo', executionStatus: 'completed' })
        await store.createSessionLog(newPhysicalSessionId(id, 0), [{ role: 'user', content: 'old' }])
        await store.createSessionLog(newPhysicalSessionId(id, 1), id === sessionId ? history.map(row => ({ ...row })) : [{ role: 'user', content: 'other' }])
      }
      const fork = 'web:chat-fork'
      await store.saveState(fork, { sessionId: fork, segmentIndex: 0, physicalIdVersion: 2, mode: 'session', executionStatus: 'completed',
        parent: { id: sessionId, physicalId: newPhysicalSessionId(sessionId, 1), index: 1 } })
      await store.createSessionLog(newPhysicalSessionId(fork, 0), [{ role: 'user', content: 'new' }])
      await sessions.start(); await web.start(app)
      const snap = await readConversationSnapshot(sessions, sessionId)
      assert.ok(snap.data && 'chat' in snap.data)
      const data = await (await app.request('/api/chat/session?chatId=chat-photos&historyWindow=recent')).json()
      assert.deepEqual(data.history, JSON.parse(JSON.stringify(snap.data.chat.history)))
      const matches = [...JSON.stringify(data.history).matchAll(/shadow-image:([a-f0-9]{64}):1/g)]
      assert.equal(matches.length, 2)
      const url = (index: number, id = sessionId, segment = 1) => `/api/media?sessionId=${encodeURIComponent(id)}&segment=${segment}&imageId=${matches[index][1]}&variant=original`
      assert.equal((await app.request(url(0, 'web:other'))).status, 404)
      assert.equal((await app.request(url(0, sessionId, 0))).status, 404)
      assert.equal((await app.request(url(0) + '&path=uploads/file')).status, 400)
      const legacy = await app.request(url(0)); assert.equal(legacy.status, 200)
      assert.equal(legacy.headers.get('content-type'), 'image/png')
      assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), png)
      assert.deepEqual(Buffer.from(await (await app.request(url(1))).arrayBuffer()), original)
      assert.deepEqual(Buffer.from(await (await app.request(url(1, fork, 0))).arrayBuffer()), original)
      await writeFile(join(dir, name), png)
      assert.equal((await app.request(url(1))).status, 404, 'changed upload is never substituted')
      for (const variant of ['thumb', 'preview']) assert.equal((await app.request(url(0).replace('original', variant))).status, 200)
      allowed = false
      assert.equal((await app.request(url(0).replace('original', 'thumb'))).status, 401)
      assert.equal((await app.request(url(1))).status, 401)
    } finally { await web.stop(); await sessions.stop(); store.close?.() }
  })
})

test('streamed large chat photo: full original survives admission; only the reduced copy enters history', async () => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const sessions = new SessionManager({ workspace, store, bus: new Bus(),
      agentTypes: { resolve: () => ({ name: 'general' }) },
      getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 999, temperature: 0 }),
    } as unknown as SessionManagerDeps)
    const app = new Hono()
    const web = new WebChannel(new Bus(), { workspace, sessionManager: sessions, authorize: () => true })
    try {
      await store.saveState(sessionId, { sessionId, segmentIndex: 0, physicalIdVersion: 2, mode: 'session', executionStatus: 'completed' })
      await web.start(app)
      const raw = (body: Uint8Array<ArrayBuffer>) => app.request('/api/chat/upload?chatId=chat-photos&file=photo.png', {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body,
      })
      assert.equal((await raw(original)).status, 400)
      const large = Buffer.concat([png, Buffer.alloc(17 * 1024 * 1024)])
      const response = await raw(large)
      assert.equal(response.status, 200)
      const { path } = await response.json()
      const parts = await buildMediaParts([path], workspace, workspace)
      const part = parts[0]
      assert.ok(part.type === 'image_url' && part.originalUpload)
      assert.match(part.image_url.url, /^data:image\/webp;base64,/)
      assert.ok(Buffer.from(part.image_url.url.split(',')[1], 'base64').length <= MAX_IMAGE_BYTES)
      assert.equal(part.originalUpload.sha256, createHash('sha256').update(large).digest('hex'))
      await store.createSessionLog(newPhysicalSessionId(sessionId, 0), [{ role: 'user', content: parts }])
      await sessions.start()
      const id = /shadow-image:([a-f0-9]{64}):0/.exec(JSON.stringify(displayHistory([{ role: 'user', content: parts }], 0)))![1]
      const full = await app.request(`/api/media?sessionId=${sessionId}&segment=0&imageId=${id}&variant=original`)
      assert.equal(full.status, 200)
      assert.equal(full.headers.get('content-length'), String(large.length))
      assert.equal(createHash('sha256').update(Buffer.from(await full.arrayBuffer())).digest('hex'), part.originalUpload.sha256)
    } finally { await web.stop(); await sessions.stop() }
  })
})
