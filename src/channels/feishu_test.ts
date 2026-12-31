import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Bus } from '../bus/bus.ts'
import type { InboundMessage } from '../bus/events.ts'
import { FeishuChannel } from './feishu.ts'

for (const trigger of ['mention', 'all'] as const) {
  test(`Feishu ${trigger}: only a self mention wakes groups and topics or adds a reaction`, async t => {
    const channel = new FeishuChannel(new Bus(), { appId: 'app', appSecret: 'fixture' })
    t.after(() => channel.stop())
    const received: InboundMessage[] = []
    const reactions: string[] = []
    const eligible: boolean[] = []
    Object.assign(channel, {
      _running: true,
      _client: { im: { message: { create: async () => ({ code: 0, data: { message_id: 'om_sent' } }) } } },
      _addReaction: async (id: string) => reactions.push(id),
      _fetchUserName: async () => 'Actor',
      _conversationMetadata: async () => ({ name: 'Chat' }),
    })
    channel.setReceivePolicy(async (_, run) => run({ platform: 'feishu', trigger }))
    channel.setGroupPreflight((_, __, observation) => {
      if (observation) eligible.push(observation.triggerEligible === true)
      return true
    })
    channel.setReceiver(async message => {
      received.push(message)
      return { status: 'accepted', sessionId: 'fixture', inputId: message.messageId }
    })
    const send = (id: string, text: string, extra: Record<string, unknown> = {}) => channel['_onMessage']({
      sender: { sender_id: { open_id: 'ou_actor' } },
      message: { message_id: id, chat_id: 'oc_chat', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text }), ...extra },
    })
    const mention = { mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] }
    const topic = { root_id: 'om_root', thread_id: 'omt_thread' }
    channel['topicParents'].set('om_root', 'oc_chat')
    await send('unknown', '@bot', { mentions: [null, { id: { open_id: null } }] })
    channel['_botOpenId'] = 'ou_bot'
    const parent_id = await channel.send({ channel: 'feishu', chatId: 'oc_chat', content: 'hello', event: 'response', done: true })
    assert.equal(parent_id, 'om_sent')
    await send('reply', 'reply', { parent_id })
    await send('other', '@_user_1', { mentions: [{ key: '@_user_1', id: { open_id: 'ou_other' } }] })
    await send('plain', 'topic', topic)
    await send('topic', '@_user_1 hi', { ...topic, ...mention })
    await send('only', '@_user_1', mention)
    await send('dm', 'private', { chat_type: 'p2p' })
    assert.deepEqual(received.map(m => [m.chatId, m.content, m.silent]), [
      ['oc_chat', '@bot', true], ['oc_chat', 'reply', true], ['oc_chat', '@_user_1', true],
      ['om_root', 'topic', true], ['om_root', 'hi', false], ['oc_chat', '@bot', false], ['oc_chat', 'private', false],
    ])
    assert.deepEqual(eligible, [false, false, false, false, true, true])
    assert.deepEqual(reactions, ['topic', 'only', 'dm'])
  })
}
