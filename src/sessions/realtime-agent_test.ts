import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import type { OutboundMessage } from '../bus/events.ts'
import type { ChatMessage, LLMProvider, LLMResponse } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { DeepSeekProvider } from '../providers/deepseek.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { BaseSession } from './base-session.ts'
import { historyMessage } from './history-record.ts'
import type { SessionInput } from './input.ts'
import { isRealtimeReplay, realtimeAnswer, realtimeRequest } from './realtime-agent.ts'
import { hubAnswer, hubTranscript } from './realtime-hub.ts'
import { recoverStartupSessions } from './startup-recovery.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

const llm = { model: 'selected', contextWindow: 128_000, temperature: 0.7, maxTokens: 4096,
  thinking: { type: 'enabled' }, reasoningEffort: 'high' } as const
const user = (text: string): ChatMessage => ({ role: 'user', realtime: true,
  content: [{ type: 'text', text: '<sender />' }, { type: 'text', text }] })
const answer = (content: string): ChatMessage => ({ role: 'assistant', realtime: true, content })

test('voice working set stops at ordinary turns and bounds complete pairs without rewriting history', () => {
  const rows: ChatMessage[] = [user('old'), answer('old'), { role: 'user', content: 'normal' }]
  for (let i = 0; i < 8; i++) rows.push(user(`question ${i}`), answer(`reply ${i}`))
  rows.push(user('new'))
  const { messages, options } = realtimeRequest(rows, llm)
  assert.equal(messages.length, 14)
  assert.equal(messages[0]!.role, 'system')
  assert.deepEqual(messages[1]!.content, user('question 2').content)
  assert.deepEqual(messages.at(-1)!.content, user('new').content)
  assert.equal(rows.length, 20)
  assert.deepEqual(options, { model: 'selected', temperature: 0, maxTokens: 2048, thinking: { type: 'disabled' } })
  assert.equal(realtimeRequest([...rows, answer('x'.repeat(12_000)), user('ok')], llm).messages.length, 2)
  assert.equal(realtimeRequest([...rows, { role: 'assistant', content: 'normal' }, user('ok')], llm).messages.length, 2)
  assert.throws(() => realtimeRequest([user('x'.repeat(12_001))], llm), /oversized/)
  assert(!isRealtimeReplay([{ role: 'user', content: 'realtime' }]))
  for (const content of ['MEDIA:private.txt', '[file: private.txt]', 'Ok\nOPTION: do it']) {
    assert.throws(() => realtimeAnswer({ content, toolCalls: [] }), /without tools/)
  }
})

test('hub decisions can only choose eligible routes, not compose instructions or surface internal framing', () => {
  const rows = [{ sessionId: 'web:chat-example', title: 'Example', busy: false, status: 'completed' }]
  const text = '  原文！\r\n  不要改写  '
  const decide = (proposal?: object) => hubAnswer({ content: JSON.stringify({ answer: 'OK?', proposal }), toolCalls: [] }, rows, text)
  assert.deepEqual(decide(), { content: 'OK?' })
  for (const kind of ['delegate', 'desktop']) assert.deepEqual(decide({ kind }).proposal, { kind, text })
  for (const kind of ['instruct', 'open']) {
    const sessionId = rows[0]!.sessionId
    assert.deepEqual(decide({ kind, sessionId, text: 'Never send this' }).proposal, { kind, sessionId, text })
    assert.equal(decide({ kind, sessionId: 'web:chat-other' }).proposal, undefined)
  }
  assert.throws(() => hubAnswer({ content: '{"proposal":', toolCalls: [] }, rows, text), /Invalid realtime/)
  const desktop = { realtime: true, realtimeDesktop: true } as const
  assert.deepEqual(hubTranscript([
    { ...user('goal'), ...desktop },
    { ...answer('internal'), ...desktop, tool_calls: [{ id: '1', type: 'function', function: { name: 'audit', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '1', content: 'internal', ...desktop },
    { ...user('correction'), ...desktop }, { ...answer('done'), ...desktop },
  ]), [{ role: 'user', text: 'goal' }, { role: 'user', text: 'correction' }, { role: 'assistant', text: 'done' }])
})

class VoiceSession extends BaseSession {
  run(input: SessionInput, signal = new AbortController().signal) { return this.processInput(input, llm, signal) }
}
const sender = { channel: 'web', chatId: 'voice', senderId: 'web-user', messageId: 'request', admin: true }
const input: SessionInput = { id: 'request', timestamp: new Date().toISOString(), kind: 'message', policy: 'interactive',
  source: { kind: 'user', sender, realtime: true }, content: '你好', replyTo: { channel: 'web', chatId: 'voice' } }

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: realtime refusal, replay after reload, cancellation and return to ordinary inference`, async t => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      try {
        const bus = new Bus(), tools = new Tools(workspace), outbound: OutboundMessage[] = []
        bus.on('message.outbound', event => { outbound.push(event) })
        let effects = 0
        tools.register({ name: 'action', description: 'fixture', parameters: { type: 'object', properties: {} },
          async execute() { effects++; return 'unexpected' } })
        const requests: Array<Parameters<LLMProvider['chat']>> = []
        const pending = Promise.withResolvers<LLMResponse>(), started = Promise.withResolvers<void>()
        const provider: LLMProvider = { name: 'fixture', listModels: () => [], async chat(...args) {
          requests.push(args)
          if (requests.length === 1) return { content: null, toolCalls: [{ id: 'bad', name: 'action', arguments: {} }] }
          if (requests.length === 3) { started.resolve(); return pending.promise }
          return { content: 'hello', toolCalls: [] }
        } }
        const id = 'web:voice'
        const create = (history: ChatMessage[]) => new VoiceSession(workspace, id,
          { sessionId: id, mode: 'session', segmentIndex: 0 }, history, provider, new SessionTools(tools, workspace), bus, store)
        const initial = create([{ role: 'system', content: 'ordinary prompt' }, { role: 'user', content: 'normal history' }])
        const log = t.mock.method(console, 'error', () => {})
        assert.equal((await initial.run(input))?.status, 'failed')
        assert.equal(effects, 0)
        assert.equal(requests.length, 1)
        assert.equal(log.mock.calls.length, 1)
        const reload = async () => (await Array.fromAsync(store.readSessionLog(initial.physicalSessionId)))
          .map(historyMessage).filter((row): row is ChatMessage => !!row)
        const restored = await reload()
        assert(isRealtimeReplay(restored))
        const session = create(restored)
        const retry: SessionInput = { kind: 'control', command: { type: 'retry' }, source: { kind: 'user', sender },
          id: 'retry', timestamp: input.timestamp }
        assert.equal((await session.run(retry))?.content, 'hello')
        assert.equal((await reload()).at(-1)?.realtime, true)
        assert.equal(outbound.at(-1)?.content, 'hello')
        const controller = new AbortController()
        const running = session.run({ ...input, id: 'stop' }, controller.signal)
        await started.promise
        controller.abort()
        assert.equal((await running)?.status, 'cancelled')
        const stopped = (await store.getState(id))!
        assert.equal(stopped.recovery, undefined)
        await recoverStartupSessions(store, [stopped], () => true)
        assert.equal(stopped.recovery, undefined)
        pending.resolve({ content: 'late', toolCalls: [] })
        for (const [messages, defs, opts] of requests) {
          assert.deepEqual(defs, [])
          assert.equal(opts?.thinking?.type, 'disabled')
          assert.equal(opts?.reasoningEffort, undefined)
          assert.equal(opts?.temperature, 0)
          assert.doesNotMatch(JSON.stringify(messages), /ordinary prompt|normal history|runtime-context|"realtime":/)
        }
        assert.equal((await session.run({ ...input, id: 'normal', source: { kind: 'user', sender } }))?.status, 'completed')
        assert.equal(requests.length, 4)
        assert.equal(requests[3]![2]?.thinking?.type, 'enabled')
        assert.equal(requests[3]![2]?.reasoningEffort, 'high')
        assert(!isRealtimeReplay(await reload()))
        assert(!outbound.some(event => event.content === 'late'))
        assert.equal(effects, 0)
      } finally { store.close?.() }
    })
  })
}

test('DeepSeek receives a streaming no-think transcript, without inherited effort or tool schemas', async t => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const provider = new DeepSeekProvider('selected', { apiKey: 'fixture' })
    const bus = new Bus(), id = 'web:voice'
    const session = new VoiceSession(workspace, id, { sessionId: id, mode: 'session', segmentIndex: 0 }, [],
      provider, new SessionTools(new Tools(workspace), workspace), bus, store)
    let body: Record<string, unknown> | undefined
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body))
      const data = ['你', '好'].map((content, i) => 'data: ' + JSON.stringify({ choices: [
        { index: 0, delta: { content }, finish_reason: i ? 'stop' : null },
      ] }))
      return new Response([...data, 'data: [DONE]', ''].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } })
    })
    let previews = 0
    bus.on('session.generation', () => { previews++ })
    assert.equal((await session.run(input))?.content, '你好')
    assert(body)
    assert.equal(body.stream, true)
    assert.equal(body.temperature, 0)
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert(!('reasoning_effort' in body) && !('tools' in body))
    assert(previews > 0)
  })
})
