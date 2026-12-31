import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { channelSessionId, type OutboundMessage } from '../bus/events.ts'
import { confirmQQPart, observeQQDelivery, registerQQDispatcher, settleQQDelivery } from '../bus/qq-delivery.ts'
import { BotInstanceStore } from '../channels/bot-store.ts'
import { ChannelManager } from '../channels/manager.ts'
import { QQChannel } from '../channels/qq.ts'
import { ConfigSchema } from '../config/schema.ts'
import type { ChatMessage, LLMProvider } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { HandoffManager } from './handoff/manager.ts'
import type { SessionTurnFact } from './input.ts'
import { isQQDeliveryEvent } from './runtime-context-contract.ts'
import { qqDeliveryEvent } from './runtime-context-event.ts'
import { prepareSessionRecovery } from './recovery.ts'
import { Session } from './session.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionManager } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState, SessionStore } from './session-store.ts'

const address = { projectId: 'p', platform: 'qq', botInstanceId: 'private-bot', conversationId: 'group:private-room' }
const answer: OutboundMessage = { channel: 'qq', chatId: address.conversationId, channelAddress: address,
  event: 'response', done: true, finalAnswer: true, content: 'private answer', replyTo: 'private-id' }

test('QQ observation requires a running matching dispatcher and a nonempty scoped v2 final answer', () => {
  const bus = new Bus(), signal = new AbortController().signal
  assert.equal(observeQQDelivery(bus, answer, signal), undefined)
  const unregister = registerQQDispatcher(bus, 'p')
  for (const patch of [{ channel: 'web' }, { channelAddress: undefined }, { finalAnswer: false }, { done: false },
    { inferenceError: true }, { content: '  ' }, { channelAddress: { ...address, projectId: 'other' } },
    { chatId: 'channel:abc', channelAddress: { ...address, conversationId: 'channel:abc' } }]) {
    assert.equal(observeQQDelivery(bus, { ...answer, ...patch }, signal), undefined)
  }
  unregister()
  assert.equal(observeQQDelivery(bus, answer, signal), undefined)
})

test('part acknowledgments correlate by identity; missing acks, timeout and abort never imply success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bus = new Bus(), controller = new AbortController()
  registerQQDispatcher(bus, 'p')
  const first = { ...answer, media: ['private-1', 'private-2'] }, second = { ...first }
  const observe = (msg: OutboundMessage) => observeQQDelivery(bus, msg, controller.signal)!
  const a = observe(first), b = observe(second)
  confirmQQPart(first); confirmQQPart(first)
  settleQQDelivery(second)
  settleQQDelivery(first, { kind: 'quota', outcome: 'rejected' })
  assert.match(await a, /partial.*text=1\/1, attachments=1\/2.*attachment 2 failed.*quota/)
  assert.match(await b, /unknown.*text=0\/1, attachments=0\/2.*text uncertain/)
  const c2c = { ...first, chatId: 'c2c:one', channelAddress: { ...address, conversationId: 'c2c:one' }, content: '' }
  const timeout = observe(c2c)
  t.mock.timers.tick(60_000)
  confirmQQPart(c2c)
  t.mock.timers.tick(4 * 60_000)
  confirmQQPart(c2c); settleQQDelivery(c2c)
  assert.match(await timeout, /partial.*Observation timed out; delivery may still finish.*text=0\/0, attachments=1\/2.*attachment 2 uncertain/)
  const aborted = observe(answer)
  controller.abort(new Error('private'))
  assert.match(await aborted, /Delivery unknown/)
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: restart after a persisted QQ diagnostic settles stale running state`, async () => {
    await withTempWorkspace(async workspace => {
      const directory = join(workspace, 'sessions')
      let store: SessionStore = new Store(directory)
      await store.init()
      const state: SessionState = { sessionId: 'web:original', segmentIndex: 0, mode: 'session', executionStatus: 'running' }
      const receipt = await qqDeliveryEvent('Delivery unknown.', workspace)
      const physicalId = physicalSessionId(state)
      try {
        await store.saveState(state.sessionId, state)
        await store.createSessionLog(physicalId, [{ role: 'assistant', content: 'Done' }, { ...receipt }])
        store.close?.()
        store = new Store(directory); await store.init()
        const restored = await store.getState(state.sessionId)
        assert.ok(restored)
        assert.equal(restored.executionStatus, 'running')
        await prepareSessionRecovery(store, restored)
        assert.equal(restored.executionStatus, 'completed')
        assert.equal(restored.recovery, undefined)
        assert.equal((await store.getState(state.sessionId))?.executionStatus, 'completed')
        // Matching tag text without the trusted envelope is still ordinary pending input.
        await store.appendRawEvents(physicalId, [{ role: 'user', content: receipt.content }])
        await prepareSessionRecovery(store, state)
        assert.equal(state.recovery?.reason, 'interrupted')
      } finally { store.close?.() }
    })
  })

  test(`${Store.name}: follow-ups during a pending QQ POST see the dispatch diagnostic in FIFO order`, { timeout: 15000 }, async t => {
    await withTempWorkspace(async workspace => {
      const bus = new Bus(), directory = join(workspace, 'sessions')
      let store: SessionStore = new Store(directory)
      await store.init()
      const id = channelSessionId(address)
      const state: SessionState = { sessionId: id, mode: 'session', projectId: 'p', segmentIndex: 0, physicalIdVersion: 2,
        channelSource: { version: 1, projectId: 'p', connectionId: address.botInstanceId, platform: 'qq',
          conversationId: address.conversationId, kind: 'group' } }
      const sessions = { getSessionState: () => undefined } as unknown as SessionManager
      const manager = new ChannelManager(ConfigSchema.parse({ agent: { workspace } }), bus, sessions, async () => assert.fail(), {
        projectId: 'p', instanceStore: new BotInstanceStore({ projectId: 'p', path: join(workspace, 'bots.json') }),
      })
      const requests: ChatMessage[][] = [], facts: SessionTurnFact[] = [], outbound: OutboundMessage[] = []
      const provider: LLMProvider = { name: 'fixture', listModels: () => [], async chat(messages) {
        requests.push(structuredClone(messages))
        return { content: `private answer ${requests.length}`, toolCalls: [] }
      } }
      const tools = new SessionTools(new Tools(workspace), workspace)
      tools.stampOutput = msg => ({ ...msg })
      const llm = { model: 'fixture', temperature: 0, contextWindow: 100000 }
      const handoff = new HandoffManager(provider, llm.contextWindow, { autoHandoff: false }, workspace, store)
      const session = new Session(workspace, id, state, [{ role: 'system', content: 'Stable' }], provider,
        tools, bus, store, handoff, () => {})
      const finished = Promise.withResolvers<void>()
      const posting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      bus.on('session.turn.finished', fact => { facts.push(fact); if (facts.length === 5) finished.resolve() })
      const qq = new QQChannel(bus, { appId: 'fixture', secret: 'fixture', workspace })
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'fixture', expires_in: 7200 })
        assert.equal(new URL(url).pathname, '/v2/groups/private-room/messages')
        await new Promise(resolve => setImmediate(resolve))
        if (outbound.length === 1) {
          posting.resolve()
          await release.promise
          return Response.json({ code: 40034128, message: 'private error' }, { status: 403 })
        }
        if (outbound.length === 2) throw new Error('private error')
        return Response.json({ id: 'private-id' })
      })
      manager.deliver = async msg => {
        outbound.push(msg)
        await qq.onMessage(msg)
      }
      try {
        await manager.startAll(new Hono())
        for (const [i, policy] of (['queue', 'queue', 'next-step', 'interactive'] as const).entries()) {
          if (i === 1) await posting.promise
          session.dispatch({ kind: 'message', id: `fixture-${i}`, timestamp: new Date().toISOString(), policy,
            source: policy === 'interactive' ? { kind: 'user', sender: { channel: 'qq', chatId: address.conversationId,
              senderId: 'person', channelAddress: address, messageId: 'interactive' } }
              : { kind: 'session', sessionId: 'web:other', coordination: { intent: 'handoff' } },
            content: `handoff ${i}` }, llm)
        }
        release.resolve()
        session.dispatch({ kind: 'message', id: 'wake', timestamp: new Date().toISOString(), policy: 'queue',
          source: { kind: 'event', source: 'bot-wake', type: 'bot-wake', eventId: 'wake' }, content: 'silent wake' }, llm)
        await finished.promise
        assert.equal(requests.length, 5)
        assert.equal(outbound.length, 4, 'no extra output for receipts or suppressed wake')
        assert.deepEqual(facts.map(f => f.status), Array(5).fill('completed'))
        const receipts = session.history.filter(isQQDeliveryEvent)
        assert.equal(receipts.length, 4)
        // isQQDeliveryEvent already checks the strict UUID envelope. Random UUIDs and
        // timestamp milliseconds can contain “403”; only inspect the diagnostic payload.
        for (const { content, timestamp, ...fields } of receipts) {
          assert.ok(Array.isArray(content) && content.length > 1)
          if (timestamp !== undefined) assert.equal(new Date(timestamp).toISOString(), timestamp)
          assert.doesNotMatch(JSON.stringify({ ...fields, content: content.slice(1) }), /private|403|40034128/)
        }
        assert.equal(isQQDeliveryEvent({ ...receipts[0], name: undefined }), false)
        for (const [i, pattern] of [/rejected.*quota/, /unknown/, /Delivery confirmed/, /Delivery confirmed/].entries()) {
          assert.match(JSON.stringify(receipts[i]), pattern)
          if (i === 3) continue
          const next = requests[i + 1]!
          assert.deepEqual(next[0], { role: 'system', content: 'Stable' })
          const answerIndex = next.findIndex(m => m.role === 'assistant' && m.content === `private answer ${i + 1}`)
          assert.ok(answerIndex >= 0)
          assert.deepEqual(next[answerIndex + 1], receipts[i])
          assert.match(JSON.stringify(next[answerIndex + 2]), new RegExp(`handoff ${i + 1}`))
        }
        session.stop(); await session.completion
        store.close?.()
        store = new Store(directory); await store.init()
        const rows = await Array.fromAsync(store.readSessionLog(physicalSessionId(state)))
        assert.deepEqual(rows.filter(isQQDeliveryEvent), receipts)
      } finally {
        release.resolve()
        session.stop(); await session.completion
        await manager.stopAll(); await qq.stop(); bus.stopAll(); store.close?.()
      }
    })
  })
}
