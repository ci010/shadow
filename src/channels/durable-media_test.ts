import { verifyMediaReveal } from '../utils/media-reveal.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { createTempWorkspace } from '../testing/workspace.ts'
import { sessionWorkspacePath } from '../utils/paths.ts'
import type { ChatMessage } from '../providers/provider.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import { resolveDurableMedia } from './durable-media.ts'
import { WebChannel } from './web.ts'

// Synthetic Documents path only: never read real user documents.
test('durable MEDIA declarations grant one file, not prose, code, tools, users, siblings or arbitrary absolute paths', async () => {
  const workspace = await createTempWorkspace()
  const root = join(workspace, 'Documents', 'Shadow')
  const file = join(root, '中文 报告', '报告.md')
  const sibling = join(root, 'secret.md')
  const outside = join(workspace, 'private.md')
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, '# 合成报告')
  await writeFile(sibling, 'not attached')
  await writeFile(outside, 'outside')
  const content = `Report: MEDIA:"${file}"`
  const history: ChatMessage[] = [{ role: 'assistant', content }]
  try {
    assert.equal(await resolveDurableMedia(file, history, [root]), file)
    assert.equal(await resolveDurableMedia(sibling, history, [root]), null)
    assert.equal(await resolveDurableMedia(outside, [{ role: 'assistant', content: `MEDIA:${outside}` }], [root]), null)
    for (const role of ['user', 'tool', 'system'] as const) {
      assert.equal(await resolveDurableMedia(file, [{ role, content }], [root]), null)
    }
    for (const text of [file, `\`MEDIA:${file}\``, `\`\`\`text\nMEDIA:${file}\n\`\`\``]) {
      assert.equal(await resolveDurableMedia(file, [{ role: 'assistant', content: text }], [root]), null)
    }
    assert.equal(await resolveDurableMedia(file, [], [root]), null)
    assert.equal(await resolveDurableMedia(file, history, []), null)
  } finally { await rm(workspace, { recursive: true, force: true }) }
})

test('durable media rejects junction escape and a redirected Shadow root', async () => {
  const workspace = await createTempWorkspace()
  const root = join(workspace, 'Shadow')
  const outside = join(workspace, 'outside')
  await mkdir(root)
  await mkdir(outside)
  await writeFile(join(outside, 'secret.md'), 'secret')
  await symlink(outside, join(root, 'escape'), 'junction')
  await symlink(outside, join(workspace, 'redirected'), 'junction')
  try {
    for (const [path, allowed] of [[join(root, 'escape', 'secret.md'), root], [join(workspace, 'redirected', 'secret.md'), join(workspace, 'redirected')]]) {
      assert.equal(await resolveDurableMedia(path!, [{ role: 'assistant', content: `MEDIA:${path}` }], [allowed!]), null)
    }
  } finally { await rm(workspace, { recursive: true, force: true }) }
})

test('media route serves historical durable Chinese attachments with GET/HEAD/range and preserves session isolation', async t => {
  const oldKey = process.env.SHADOW_DESKTOP_MEDIA_KEY
  process.env.SHADOW_DESKTOP_MEDIA_KEY = 'synthetic-desktop-key'
  t.after(() => { if (oldKey === undefined) delete process.env.SHADOW_DESKTOP_MEDIA_KEY; else process.env.SHADOW_DESKTOP_MEDIA_KEY = oldKey })
  const workspace = await createTempWorkspace()
  const root = join(workspace, 'Documents', 'Shadow')
  const file = join(root, '测试 报告.md')
  await mkdir(root, { recursive: true })
  await writeFile(file, 'synthetic report')
  await mkdir(sessionWorkspacePath(workspace, 'web:owner'), { recursive: true })
  await mkdir(sessionWorkspacePath(workspace, 'web:other'), { recursive: true })
  const manager = {
    getSessionState: (id: string) => ['web:owner', 'web:other'].includes(id) ? { sessionId: id } : null,
    getHistory: async (id: string) => ({ messages: id === 'web:owner' ? [{ role: 'assistant', content: `MEDIA:${file}` }] : [] }),
  } as unknown as SessionManager
  const channel = new WebChannel(new Bus(), { authorize: () => true, workspace, sessionManager: manager, durableMediaRoots: async () => [root] })
  const app = new Hono()
  await channel.start(app)
  const url = (chat: string) => `/api/media?chatId=${chat}&path=${encodeURIComponent(file)}&download=1`
  try {
    for (const method of ['GET', 'HEAD']) {
      const response = await app.request(url('owner'), { method })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('Content-Disposition')!, /attachment;/)
      assert.equal(await response.text(), method === 'HEAD' ? '' : 'synthetic report')
    }
    const metadata = await app.request(url('owner') + '&reveal=1')
    const { proof } = await metadata.json()
    assert.equal(verifyMediaReveal(proof, 'synthetic-desktop-key'), true)
    assert.equal(proof.path, file)
    assert.equal(verifyMediaReveal(proof, 'another-electron-host'), false)
    for (const chat of ['other', 'missing']) assert.equal((await app.request(url(chat) + '&reveal=1')).status, 404)
    const range = await app.request(url('owner'), { headers: { Range: 'bytes=0-4' } })
    assert.equal(range.status, 206)
    assert.equal(await range.text(), 'synth')
    for (const chat of ['other', 'missing']) assert.equal((await app.request(url(chat))).status, 404)
    assert.equal((await app.request(`/api/media?sessionId=web%3Aowner&path=${encodeURIComponent(file)}`)).status, 404)
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('media route serves durable attachments from compacted prior segments of the same session only', async () => {
  const workspace = await createTempWorkspace()
  const root = join(workspace, 'Videos', 'Shadow')
  const file = join(root, 'demo.mp4')
  await mkdir(root, { recursive: true })
  await writeFile(file, 'synthetic video')
  await mkdir(sessionWorkspacePath(workspace, 'web:owner'), { recursive: true })
  await mkdir(sessionWorkspacePath(workspace, 'web:other'), { recursive: true })
  const ownerState = { sessionId: 'web:owner', segmentIndex: 2, physicalIdVersion: 2 as const }
  const otherState = { sessionId: 'web:other', segmentIndex: 2, physicalIdVersion: 2 as const }
  const segment0 = physicalSessionId(ownerState, 0)
  const segment1 = physicalSessionId(ownerState, 1)
  const queries: Array<string | undefined> = []
  const manager = {
    getSessionState: (id: string) => id === 'web:owner' ? ownerState : id === 'web:other' ? otherState : null,
    getHistory: async (id: string, query?: { physicalId?: string }) => {
      if (id === 'web:owner') queries.push(query?.physicalId)
      if (id === 'web:owner' && query?.physicalId === segment1) {
        return { messages: [{ role: 'assistant', content: `MEDIA:${file}` }] }
      }
      return { messages: [{ role: 'user', content: 'Compaction summary', name: '__compaction_summary__' }] }
    },
  } as unknown as SessionManager
  const channel = new WebChannel(new Bus(), { authorize: () => true, workspace, sessionManager: manager, durableMediaRoots: async () => [root] })
  const app = new Hono()
  await channel.start(app)
  try {
    const owner = await app.request(`/api/media?chatId=owner&path=${encodeURIComponent(file)}`)
    assert.equal(owner.status, 200)
    assert.equal(await owner.text(), 'synthetic video')
    assert.deepEqual(queries, [undefined, segment1])
    assert.equal(queries.includes(segment0), false)
    const other = `/api/media?chatId=other&path=${encodeURIComponent(file)}`
    assert.equal((await app.request(other)).status, 404)
    assert.equal((await app.request(other, { method: 'HEAD' })).status, 404)
    assert.equal((await app.request(other, { headers: { Range: 'bytes=0-4' } })).status, 404)
    assert.equal((await app.request(other + '&reveal=1')).status, 404)
    assert.equal((await app.request(other.replace('chatId=other', 'chatId=missing'))).status, 404)
    assert.deepEqual(queries, [undefined, segment1], 'no other chat consults the owning session')
  } finally {
    await channel.stop()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('legacy image previews stay separate from durable media, including directory aliases', async t => {
  const workspace = await createTempWorkspace()
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const root = join(workspace, 'Pictures', 'Shadow')
  await mkdir(root, { recursive: true })
  await mkdir(sessionWorkspacePath(workspace, 'web:viewer'), { recursive: true })
  await writeFile(join(root, 'image.png'), 'durable')
  await writeFile(join(workspace, 'preview.png'), 'local preview')
  await symlink(root, join(workspace, 'alias'), 'junction')
  const manager = {
    getSessionState: () => ({ sessionId: 'web:viewer', segmentIndex: 0 }),
    getHistory: async () => ({ messages: [] }),
  } as unknown as SessionManager
  const channel = new WebChannel(new Bus(), { authorize: () => true, workspace, sessionManager: manager, durableMediaRoots: async () => [root] })
  const app = new Hono()
  await channel.start(app)
  t.after(() => channel.stop())
  const preview = (path: string) => app.request(`/api/media?chatId=viewer&path=${encodeURIComponent(path)}`)
  assert.equal((await preview(join(root, 'image.png'))).status, 404)
  assert.equal((await preview(join(workspace, 'alias', 'image.png'))).status, 404)
  assert.equal(await (await preview(join(workspace, 'preview.png'))).text(), 'local preview')
})
