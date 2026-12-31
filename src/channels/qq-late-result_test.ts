import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { stampPersonalOutput } from '../bots/personal-output.ts'
import { Bus } from '../bus/bus.ts'
import type { OutboundMessage } from '../bus/events.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { QQChannel } from './qq.ts'
import { QQPassiveReplies } from './qq-replies.ts'

const start = Date.UTC(2026, 11, 27, 11, 17, 10)
const hour = 3_600_000
const accepted = () => Response.json({ id: 'receipt' })
const refused = (code: number) => Response.json({ err_code: code }, { status: 403 })

async function fixture(t: TestContext, group = false, workspace = '') {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const channel = new QQChannel(new Bus(), { appId: 'fixture', secret: 'fixture', markdown: group, triggerMode: 'all', workspace })
  t.after(() => channel.stop())
  channel.setReceiver(async message => ({ status: 'accepted', sessionId: 'fixture', inputId: message.messageId }))
  const calls: Record<string, unknown>[] = []
  const uploads: number[] = []
  const hooks = { post: accepted, files: () => Response.json({ file_info: 'prepared' }) }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'fixture', expires_in: 7200 })
    if (url === 'https://upload.example.test/part') return new Response(null)
    const body = JSON.parse(String(init.body))
    const root = group ? '/v2/groups/room' : '/v2/users/person'
    const path = new URL(url).pathname
    if (path === `${root}/upload_prepare`) {
      uploads.push(body.file_type)
      return Response.json({ upload_id: 'upload', block_size: '1024', parts: [{ index: 0, presigned_url: 'https://upload.example.test/part' }] })
    }
    if (path === `${root}/upload_part_finish`) return Response.json({})
    if (path === `${root}/files`) return hooks.files()
    assert.equal(path, `${root}/messages`)
    calls.push(body)
    return hooks.post()
  })
  const receive = (id: string) => channel['handleDispatch'](group ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE', {
    id, group_openid: 'room', author: { user_openid: 'person', member_openid: 'person' }, content: 'hello', timestamp: new Date(Date.now()).toISOString(),
  })
  await receive('first')
  const answer: OutboundMessage = { channel: 'qq', chatId: group ? 'group:room' : 'c2c:person', replyTo: 'first', content: 'result', done: true, event: 'response', finalAnswer: true }
  const send = (changes?: Partial<OutboundMessage>, check = () => {}) => channel.onMessage(stampPersonalOutput({ ...answer, ...changes }, check))
  return { channel, calls, uploads, hooks, receive, send, answer }
}

for (const group of [false, true]) {
  test(`QQ ${group ? 'group' : 'private'}: late final answer uses original chat once, not a newer msg_id`, async t => {
    const { channel, calls, receive, send, answer } = await fixture(t, group)
    t.mock.timers.tick(hour)
    await receive('second')
    await assert.rejects(channel.onMessage(answer), { kind: 'expired' })
    await assert.rejects(send({ finalAnswer: undefined }), { kind: 'expired' })
    await assert.rejects(send({ inferenceError: true }), { kind: 'expired' })
    await assert.rejects(send({ replyTo: 'missing' }), { kind: 'invalid_source' })
    await Promise.all([send(), assert.rejects(send())])
    assert.deepEqual([...calls], [group ? { markdown: { content: 'result' }, msg_type: 2 } : { content: 'result', msg_type: 0 }])
    await send({ replyTo: 'second' })
    assert.equal(calls[1].msg_id, 'second')
    assert.equal(calls[1].msg_seq, 1)
  })

  test(`QQ ${group ? 'group' : 'private'}: earlier prompts share quota; only final answers may push on exhaustion`, async t => {
    const { calls, send } = await fixture(t, group)
    const limit = group ? 5 : 4
    for (let i = 0; i < limit; i++) await send({ finalAnswer: undefined })
    await assert.rejects(send({ finalAnswer: undefined }), { kind: 'quota' })
    await send()
    assert.deepEqual(calls.map(c => c.msg_seq), [...Array.from({ length: limit }, (_, i) => i + 1), undefined])
    assert.ok(!('msg_id' in calls[limit]))
  })
}

for (const [name, reject, kind] of [
  ['network', () => { throw Error('lost') }, 'unknown'],
  ['missing receipt', () => Response.json({}), 'unknown'],
  ['conflicting receipt', () => Response.json({ id: 'maybe', err_code: 304103 }), 'unknown'],
  ['server error', () => Response.json({ code: 304103 }, { status: 503 }), 'unknown'],
  ['duplicate', () => refused(40054005), 'duplicate'],
  ['permission', () => refused(40034105), 'permission'],
  ['push disabled', () => refused(40054013), 'permission'],
  ['daily rate', () => refused(40034146), 'rate'],
  ['rate', () => refused(40034100), 'rate'],
  ['invalid source', () => refused(40034024), 'invalid_source'],
] as const) test(`QQ ${name}: neither immediate nor delayed repeat`, async t => {
  const { hooks, calls, send } = await fixture(t)
  hooks.post = reject
  await assert.rejects(send(), { kind })
  t.mock.timers.tick(hour)
  await assert.rejects(send())
  assert.equal(calls.length, 1)
})

for (const [name, reject] of [
  ['legacy code', () => Response.json({ code: 304103 }, { status: 403 })],
  ['err_code', () => refused(40034005)],
  ['business error', () => Response.json({ err_code: '40034128' })],
] as const) test(`QQ ${name}: one active send after explicit passive rejection; never retry active`, async t => {
  const { hooks, calls, send } = await fixture(t)
  hooks.post = reject
  await assert.rejects(send())
  assert.deepEqual(calls, [{ msg_type: 0, content: 'result', msg_id: 'first', msg_seq: 1 }, { msg_type: 0, content: 'result' }])
})

for (const mode of ['8m27s', 'late', 'near', 'upload crosses expiry', 'passive rejected', 'upload rejected', 'revoked'] as const) {
  test(`QQ text + APK: ${mode}`, async t => withTempWorkspace(async workspace => {
    const { hooks, calls, send, uploads } = await fixture(t, false, workspace)
    const file = join(workspace, 'build.apk')
    await writeFile(file, 'fixture')
    t.mock.timers.tick(mode === 'late' ? hour : mode === 'near' ? hour - 10_000 : 507_385)
    let current = true
    hooks.files = () => {
      if (mode === 'upload crosses expiry') t.mock.timers.tick(hour)
      if (mode === 'upload rejected') return refused(40034005)
      return Response.json({ file_info: 'prepared' })
    }
    hooks.post = () => {
      if (calls.length === 2) {
        if (mode === 'revoked') current = false
        if (mode === 'passive rejected' || !current) return refused(40034128)
      }
      return accepted()
    }
    const result = send({ media: [file] }, () => { if (!current) throw Error('revoked') })
    if (mode === 'revoked') await assert.rejects(result, /revoked/)
    else if (mode === 'upload rejected') await assert.rejects(result, { kind: 'expired' })
    else await result
    assert.deepEqual(uploads, [4])
    const text = { msg_type: 0, content: 'result' }
    const media = { msg_type: 7, media: { file_info: 'prepared' } }
    const expected: Record<string, unknown>[] = [mode === 'late' ? text : { ...text, msg_id: 'first', msg_seq: 1 }]
    if (['8m27s', 'passive rejected', 'revoked'].includes(mode)) expected.push({ ...media, msg_id: 'first', msg_seq: 2 })
    if (!['8m27s', 'revoked', 'upload rejected'].includes(mode)) expected.push(media)
    assert.deepEqual(calls, expected)
  }))
}

test('QQ group attachment-only batch switches once and keeps remaining parts active', async t => withTempWorkspace(async workspace => {
  const { hooks, calls, send, uploads } = await fixture(t, true, workspace)
  const media = ['image.png', 'clip.mp4', 'audio.wav'].map(name => join(workspace, name))
  for (const path of media) await writeFile(path, 'fixture')
  hooks.post = () => calls.length === 1 ? refused(304103) : accepted()
  await send({ content: '', media })
  assert.deepEqual(uploads, [1, 2, 3])
  assert.deepEqual(calls.map(c => c.msg_seq), [1, undefined, undefined, undefined])
  assert.equal(calls.filter(c => 'msg_id' in c).length, 1)
}))

test('QQ late result requires original admission and bounded lifetime', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const replies = new QQPassiveReplies()
  const at = new Date(start).toISOString()
  const chat = 'c2c:person'
  const send = (id: string) => replies.send(chat, id, 1, async () => assert.fail('no delivery'), () => {})
  await assert.rejects(replies.admit(chat, 'denied', at, async () => { throw Error('denied') }))
  for (const id of ['old', 'clear']) await replies.admit(chat, id, at, async () => true)
  t.mock.timers.tick(hour)
  await assert.rejects(send('denied'), { kind: 'invalid_source' })
  t.mock.timers.tick(hour)
  await assert.rejects(send('old'), { kind: 'expired' })
  replies.clear()
  await assert.rejects(send('clear'), { kind: 'invalid_source' })
})

test('QQ missing media after accepted text is a definite attachment failure, not an uncertain send', async t => withTempWorkspace(async workspace => {
  const { calls, uploads, send } = await fixture(t, false, workspace)
  await assert.rejects(send({ media: [join(workspace, 'missing.apk'), join(workspace, 'next.apk')] }),
    { kind: 'attachment', outcome: 'rejected' })
  assert.equal(calls.length, 1)
  assert.deepEqual(uploads, [])
}))
