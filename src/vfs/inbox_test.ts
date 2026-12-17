import assert from 'node:assert/strict'
import { test } from 'node:test'
import { configureInbox, InboxStore } from '../inbox/store.ts'
import { pngFixture } from '../testing/image.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { ReadTool } from '../tools/read.ts'
import { SearchTool } from '../tools/search.ts'
import { BUILTIN_TOOLSETS, type ToolSetRenderContext } from '../tools/toolset.ts'
import { mountInbox } from './inbox.ts'
import { VirtualFs } from './virtual-fs.ts'

const owner = { channel: 'web', sessionId: 'web:owner', signal: new AbortController().signal } as ExecutionContext
function fixture() {
  const vfs = new VirtualFs()
  mountInbox(vfs, id => id === owner.sessionId)
  const reader = new ReadTool(process.cwd(), vfs)
  const searcher = new SearchTool(process.cwd(), undefined, vfs)
  return {
    vfs,
    read: (path: string, args = {}) => reader.execute({ path, ...args }, owner),
    search: (handler: string, query: string, path = 'v:inbox') => searcher.execute({ handler, query, path }, owner),
  }
}

test('Inbox read and search preserve attribution, file identity, image validation and unread state', async t => {
  const store = new InboxStore(':memory:')
  configureInbox(store)
  t.after(() => { configureInbox(undefined); store.close() })
  const { read, search } = fixture()
  const image = pngFixture(16, 16)
  const { threadId } = store.append('host', 'one', 'sender', [
    { type: 'text', text: 'First\nolder content' },
    { type: 'file', name: 'sample.txt', data: Buffer.from('one\nneedle') },
    { type: 'file', name: 'photo.png', data: image },
    { type: 'file', name: 'bad.png', data: Buffer.from('no') },
  ])
  for (let i = 0; i < 10; i++) store.append('host', 'one', 'sender', [{ type: 'text', text: `update ${i}` }])
  const path = `v:inbox/${threadId}`
  const files = `${path}/attachments`
  assert.match(String(await read('v:inbox', { flag: 'l' })), /untrusted external[\s\S]*First/)
  assert.doesNotMatch(String(await read(path)), /older content/)
  assert.match(String(await read(`${path}/full`)), /older content[\s\S]*update 9/)
  assert.match(String(await search('grep', 'older content')), /untrusted external[\s\S]*\/full:  Line 4:/)
  assert.match(String(await read(`${files}/sample.txt`, { offset: 2, flag: 'n' })), /untrusted external[\s\S]*2  needle/)
  assert.match(String(await read(`${files}/`, { flag: 'l', limit: 1 })), /items 1–1 of 3/)
  const visual = await read(`${files}/photo.png`)
  assert(typeof visual !== 'string')
  assert.match(JSON.stringify(visual.content[0]), /untrusted external/)
  assert.equal(visual.content[1].type, 'image_url')
  await assert.rejects(read(`${files}/photo.png`, { offset: 1 }), /paging/)
  await assert.rejects(read(`${files}/bad.png`), /image/i)
  store.append('host', 'one', 'sender', [{ type: 'file', name: 'sample.txt', data: Buffer.from('second') }])
  await assert.rejects(read(`${files}/sample.txt`), /Ambiguous/)
  const paths = String(await search('glob', '**/*.txt', files)).split('\n').filter(line => line.startsWith('v:inbox/'))
  assert.equal(new Set(paths).size, 2)
  const match = String(await search('grep', 'needle', files))
  const first = paths.find(p => match.includes(p))
  assert(first)
  assert.match(String(await read(first)), /needle/)
  assert.match(String(await read(files)), /sample.txt/)
  assert.equal(store.get(threadId)?.thread.unread, true)
})

test('Inbox read, list and search require owner Web execution; all writes fail', async () => {
  const { vfs } = fixture()
  for (const context of [{ ...owner, channel: 'virtual' }, { ...owner, sessionId: 'other' }, { ...owner, isGroup: true }]) {
    assert.throws(() => vfs.resolve('v:inbox', context), /owner Web/)
    assert.throws(() => vfs.list('v:inbox', context), /owner Web/)
    await assert.rejects(vfs.directory('v:inbox', context), /owner Web/)
  }
  assert.throws(() => vfs.write('v:inbox', { content: 'changed' }, owner), /read-only/)
})

test('Inbox discovery and direct Web sharing guidance are exposed by the appropriate ToolSets', () => {
  assert(BUILTIN_TOOLSETS.knowledge.vfsPrefixes?.includes('v:inbox'))
  const render = BUILTIN_TOOLSETS.sessions.instruction
  assert(typeof render === 'function')
  const ctx: ToolSetRenderContext = { mode: 'session', channel: 'web', sessionId: owner.sessionId,
    offers: name => name === 'message', policyAllows: () => true }
  assert.match(render(ctx), /shadow:IP:port.*passively.*MEDIA:/)
  assert.doesNotMatch(render({ ...ctx, channel: 'virtual' }), /shadow:IP:port/)
  assert.doesNotMatch(render({ ...ctx, offers: () => false }), /shadow:IP:port/)
})
