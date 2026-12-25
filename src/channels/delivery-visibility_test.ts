import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { channelSessionId, type OutboundMessage } from '../bus/events.ts'
import { ConfigSchema } from '../config/schema.ts'
import { readLogicalConversationHistory } from '../sessions/conversation-history.ts'
import { SessionManager } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotInstanceStore } from './bot-store.ts'
import { ChannelManager } from './manager.ts'
import { QQDeliveryError } from './qq-replies.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) test(`QQ dispatch failures are scoped, durable Web receipts only (${Store.name})`, async () => {
  await withTempWorkspace(async workspace => {
    const projectId = 'p', bus = new Bus(), store = new Store(join(workspace, 'sessions'))
    const address = { projectId, botInstanceId: 'one', conversationId: 'group:abc', platform: 'qq' }
    const id = channelSessionId(address)
    // Deliberately omit execution dependencies: displaying a receipt must never need a provider.
    const sessions = new SessionManager({ workspace, bus, store, projectId } as unknown as ConstructorParameters<typeof SessionManager>[0])
    const changed: string[] = [], invalidated: unknown[] = []
    const manager = new ChannelManager(ConfigSchema.parse({ agent: { workspace } }), bus, sessions, async () => assert.fail('No input'), {
      projectId, instanceStore: new BotInstanceStore({ projectId, path: join(workspace, 'bots.json') }),
      realtime: {
        chat: (session, payload) => { if ((payload as { event: string }).event === 'conversation_history_changed') changed.push(session) },
        invalidateSessions: (...args) => invalidated.push(args), invalidateActivity() {}, close() {},
      },
    })
    try {
      await store.saveState(id, { sessionId: id, segmentIndex: 0, projectId, mode: 'session', physicalIdVersion: 2,
        channelSource: { version: 1, projectId, connectionId: address.botInstanceId, platform: 'qq', conversationId: address.conversationId, kind: 'group' } })
      await sessions.start()
      const physicalId = SessionManager.currentPhysicalId(sessions.getSessionState(id)!)
      await store.appendRawEvents(physicalId, [{ role: 'assistant', content: 'answer kept' }])
      await manager.init(); await manager.startAll(new Hono())
      const before = await sessions.getHistory(id)
      const fact = { projectId, channel: 'qq', channelAddress: address, chatId: address.conversationId, error: 'private URL' }
      for (const invalid of [{ projectId: 'other' }, { channel: 'feishu' }, { chatId: 'wrong' }, { channelAddress: undefined },
        { channelAddress: { ...address, platform: 'feishu' } }, { channelAddress: { ...address, projectId: 'other' } },
        { channelAddress: { ...address, botInstanceId: 'two' } }]) bus.emit('channel.delivery.failed', { ...fact, ...invalid })
      bus.emit('channel.delivery.failed', { ...fact, kind: 'private URL' })
      const failures = ['expired', 'invalid_source', 'quota'] as const
      let attempts = 0, turns = 0
      bus.on('session.turn.started', () => turns++)
      manager.deliver = async () => {
        const kind = failures[attempts++]
        if (!kind) throw new Error('private URL')
        throw new QQDeliveryError(kind, 'rejected')
      }
      const outbound: OutboundMessage = { channel: 'qq', channelAddress: address, chatId: address.conversationId,
        done: true, event: 'response', replyTo: 'private ID', content: 'private content' }
      for (let i = 0; i < failures.length + 1; i++) bus.emit('message.outbound', outbound)
      bus.emit('message.outbound', { ...outbound, done: false })
      bus.emit('message.outbound', { ...outbound, event: 'tool_result' })
      await manager.stopAll()
      bus.emit('channel.delivery.failed', fact)
      assert.equal(attempts, 6)
      assert.equal(turns, 0)
      assert.deepEqual(changed, Array(5).fill(id))
      assert.deepEqual(invalidated, Array(5).fill([id, undefined, ['history']]))
      await sessions.stop(); await sessions.start()
      const { data } = await readLogicalConversationHistory(sessions, id, new URLSearchParams(), { shallow: true })
      assert.deepEqual(data?.commandResults.map(r => [r.command, r.failed, r.output]),
        ['unknown', ...failures, 'unknown'].map(kind => ['QQ', true, kind]))
      assert.doesNotMatch(JSON.stringify(data), /private/)
      assert.equal(data?.messages.at(-1)?.content, 'answer kept')
      assert.deepEqual(await sessions.getHistory(id, { executionOnly: true }), before)
      assert.equal(sessions.listSessions().length, 1)
    } finally {
      await manager.stopAll(); await sessions.stop(); bus.stopAll()
      if (store instanceof SqliteSessionStore) store.close()
    }
  })
})

test('fresh cron progress and replies remain observable without BOT delivery or failure receipts', async () => {
  await withTempWorkspace(async workspace => {
    const projectId = 'p', bus = new Bus()
    const manager = new ChannelManager(ConfigSchema.parse({ agent: { workspace } }), bus, {} as SessionManager,
      async () => assert.fail('No input'), {
        projectId, instanceStore: new BotInstanceStore({ projectId, path: join(workspace, 'bots.json') }),
      })
    const observed: string[] = [], failed: string[] = [], attempted: string[] = []
    bus.on('message.outbound', msg => { observed.push(msg.channel) })
    bus.on('channel.delivery.failed', fact => { failed.push(fact.channel) })
    const deliver = manager.deliver.bind(manager)
    manager.deliver = msg => { attempted.push(msg.channel); return deliver(msg) }
    try {
      const cron = { channel: 'cron', chatId: 'run', content: 'internal' }
      for (const event of ['tool_call', 'tool_result', 'response'] as const) {
        bus.emit('message.outbound', { ...cron, event, done: event === 'response' })
      }
      await manager.startAll(new Hono())
      const address = { projectId, botInstanceId: 'missing', conversationId: 'run', platform: 'discord' }
      // Neither a conflicting address nor a missing source BOT is observer-only.
      for (const channel of ['cron', 'discord']) {
        bus.emit('message.outbound', { ...cron, channel, channelAddress: address, event: 'response', done: true })
      }
      await manager.stopAll()
      assert.deepEqual(observed, ['cron', 'cron', 'cron', 'cron', 'discord'])
      assert.deepEqual(attempted, ['cron', 'discord'])
      assert.deepEqual(failed, ['cron', 'discord'])
    } finally {
      await manager.stopAll(); bus.stopAll()
    }
  })
})
