import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { pngFixture } from '../testing/image.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { ReadTool } from '../tools/read.ts'
import { BUILTIN_TOOLSETS, expandToolSets, type ToolSetRenderContext } from '../tools/toolset.ts'
import { mountShadows } from './shadows.ts'
import { VirtualFs } from './virtual-fs.ts'

const host = '192.168.1.2:4444'
const sessions = `v:shadows/${host}/sessions`
const id = randomUUID()
const root = `${sessions}/${id}`
const key = 'a'.repeat(64)
const photo = 'b'.repeat(64)
const files = `${root}/attachments`

function fixture() {
  const controller = new AbortController()
  const context = { channel: 'virtual', sessionId: 'virtual:reader', signal: controller.signal } as ExecutionContext
  const vfs = new VirtualFs()
  const calls: unknown[] = []
  mountShadows(vfs, {
    listShadows: () => ['self', host],
    async readExposed(peer, query, signal) {
      calls.push([peer, query])
      assert.equal(signal, controller.signal)
      if (query.op === 'list') return { op: 'list', sessions: [{ id, title: 'Example' }] }
      assert.equal(query.id, id)
      if (query.op === 'read') return {
        op: 'read', title: 'Example',
        messages: Array.from({ length: 11 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `row ${i}` })),
        attachments: [{ key, name: 'file.txt', mime: 'text/plain' }, { key: photo, name: 'picture.png', mime: 'image/png' }],
      }
      if (query.key === key) return { op: 'attachment', name: 'file.txt', mime: 'text/plain', data: Buffer.from('one\ntwo') }
      assert.equal(query.key, photo)
      return { op: 'attachment', name: 'picture.png', mime: 'image/png', data: Uint8Array.from(pngFixture(8, 8)) }
    },
  })
  const reader = new ReadTool(process.cwd(), vfs)
  return { context, controller, calls, vfs, read: (path: string, args = {}) => reader.execute({ path, ...args }, context) }
}

test('Shadows only queries the requested scope, without background reads or recursive search', async () => {
  const { context, controller, calls, vfs, read } = fixture()
  assert.match(String(await read('v:shadows')), /untrusted external[\s\S]*self\/sessions/)
  assert.match(String(await read('v:shadows/', { flag: 'l', limit: 1 })), /items 1–1 of 2/)
  assert.throws(() => vfs.list('v:shadows', context), /does not support search/)
  assert.throws(() => vfs.write(root, { content: '' }, context), /read-only/)
  await assert.rejects(read('v:shadows/self/other'), /Expected v:shadows/)
  await assert.rejects(read(`${root}/bad`), /Unknown Shadow session path/)
  await assert.rejects(read(`${files}/file.txt`), /Unknown Shadow session path/)
  assert.equal(calls.length, 0)
  assert.ok(String(await read(sessions, { flag: 'l' })).includes(root))
  assert.deepEqual(calls, [[host, { op: 'list' }]])
  const overview = String(await read(root))
  assert.equal(overview, await read(`${root}/overview`))
  assert.doesNotMatch(overview, /row 0/)
  assert.match(String(await read(`${root}/full`)), /user: row 0\nassistant: row 1/)
  assert.equal(calls.length, 4)
  controller.abort()
  await assert.rejects(read(root), /abort/i)
  assert.equal(calls.length, 4)
})

test('Shadows attachments preserve keyed identity, paged attribution and visual content', async () => {
  const { calls, read } = fixture()
  assert.ok(String(await read(files, { flag: 'l' })).includes(`${files}/${photo}/picture.png`))
  assert.match(String(await read(`${files}/${key}/file.txt`, { offset: 2, flag: 'n' })), /untrusted external[\s\S]*2  two/)
  assert.deepEqual(calls, [[host, { op: 'read', id }], [host, { op: 'attachment', id, key }]])
  await assert.rejects(read(`${files}/${key}/other.txt`), /attachment not found/)
  const visual = await read(`${files}/${photo}/picture.png`)
  assert(typeof visual !== 'string')
  assert.match(JSON.stringify(visual.content[0]), /untrusted external/)
  assert.equal(visual.content[1].type, 'image_url')
})

test('session_expose requires the sessions toolset and guidance respects policy and invoke_tool availability', () => {
  assert(BUILTIN_TOOLSETS.knowledge.vfsPrefixes?.includes('v:shadows'))
  assert(BUILTIN_TOOLSETS.sessions.dynamicTools?.includes('session_expose'))
  assert(expandToolSets(['sessions']).includes('session_expose'))
  assert(!expandToolSets(['sessions.readonly']).includes('session_expose'))
  const render = BUILTIN_TOOLSETS.sessions.instruction
  assert(typeof render === 'function')
  const ctx: ToolSetRenderContext = { mode: 'session', channel: 'web', sessionId: 'web:test', offers: name => name === 'invoke_tool', policyAllows: () => true }
  assert.match(render(ctx), /explicit permission.*session_expose.*exposed: true.*exposed: false/)
  assert.doesNotMatch(render({ ...ctx, policyAllows: name => name !== 'session_expose' }), /session_expose/)
  assert.doesNotMatch(render({ ...ctx, offers: () => false }), /session_expose/)
})
