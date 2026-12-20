import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stampPersonalOutput } from '../bots/personal-output.ts'
import { Bus } from '../bus/bus.ts'
import type { OutboundMessage } from '../bus/events.ts'
import { QQChannel } from './qq.ts'
import { QQPassiveReplies } from './qq-replies.ts'

const start = Date.UTC(2026, 11, 19, 4, 41, 39)
const chat = 'c2c:person'
const answer: OutboundMessage = {
  channel: 'qq', chatId: chat, replyTo: 'first', content: 'result', done: true, event: 'response', finalAnswer: true,
}
const leased = (changes?: Partial<OutboundMessage>) => stampPersonalOutput({ ...answer, ...changes }, () => {})

for (const mode of ['success', 'permission', 'unknown', 'expired'] as const) {
  test(`QQ delayed personal answer: ${mode}, no cross-message borrowing or retry`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start })
    const channel = new QQChannel(new Bus(), { appId: 'fixture', secret: 'fixture', markdown: false })
    t.after(() => channel.stop())
    channel.setReceiver(async message => ({ status: 'accepted', sessionId: 'fixture', inputId: message.messageId }))
    const calls: Record<string, unknown>[] = []
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'fixture', expires_in: 7200 })
      assert.equal(new URL(url).pathname, '/v2/users/person/messages')
      calls.push(JSON.parse(String(init.body)))
      if (mode === 'unknown') throw Error('connection lost')
      if (mode !== 'success') return Response.json({ code: mode === 'permission' ? 40034105 : 304103 }, { status: 403 })
      return Response.json({ id: 'receipt' })
    })
    const receive = (id: string) => channel['handleDispatch']('C2C_MESSAGE_CREATE', {
      id, author: { user_openid: 'person' }, content: 'hello', timestamp: new Date(Date.now() + 4200).toISOString(),
    })
    await receive('first')
    if (mode === 'expired') {
      // QQ rejected a live passive request: later expiry must never turn this into a second send.
      t.mock.timers.tick(11_000)
      await assert.rejects(channel.onMessage(leased()), { kind: 'expired' })
      assert.equal(calls[0].msg_id, 'first')
      assert.equal(calls[0].msg_seq, 1)
    }
    t.mock.timers.tick(300_000)
    await receive('second')
    await assert.rejects(channel.onMessage(answer), { kind: 'expired' })
    await assert.rejects(channel.onMessage(leased({ finalAnswer: undefined })), { kind: 'expired' })
    await assert.rejects(channel.onMessage(leased({ media: ['unused'] })), { kind: 'expired' })
    await assert.rejects(channel.onMessage(leased({ replyTo: 'missing' })), { kind: 'invalid_source' })
    const first = channel.onMessage(leased())
    const duplicate = assert.rejects(channel.onMessage(leased()), { kind: 'expired' })
    if (mode === 'success') await first
    else await assert.rejects(first, { kind: mode })
    await duplicate
    assert.equal(calls.length, 1)
    if (mode !== 'expired') assert.deepEqual(calls[0], { content: 'result', msg_type: 0 })
    if (mode === 'success') {
      await channel.onMessage(leased({ replyTo: 'second' }))
      assert.equal(calls[1].msg_id, 'second')
      assert.equal(calls[1].msg_seq, 1)
    }
  })
}

test('QQ late result requires original admission, unused source, private destination and bounded lifetime', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const replies = new QQPassiveReplies()
  const at = new Date(start).toISOString()
  let attempts = 0
  const send = (id: string, to = chat) => replies.send(to, id, 1, async next => next(), async () => ++attempts)
  await assert.rejects(replies.admit(chat, 'denied', at, async () => { throw Error('denied') }))
  await replies.admit('group:g', 'group', at, async () => true)
  for (const id of ['used', 'old', 'clear']) await replies.admit(chat, id, at, async () => true)
  await send('used')
  t.mock.timers.tick(300_000)
  await assert.rejects(send('denied'), { kind: 'invalid_source' })
  await assert.rejects(send('group', 'group:g'), { kind: 'expired' })
  await assert.rejects(send('used'), { kind: 'expired' })
  t.mock.timers.tick(3_600_000)
  await assert.rejects(send('old'), { kind: 'expired' })
  replies.clear()
  await assert.rejects(send('clear'), { kind: 'invalid_source' })
  assert.equal(attempts, 0)
})
