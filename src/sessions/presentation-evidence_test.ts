import assert from 'node:assert/strict'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { Bus } from '../bus/bus.ts'
import { Tools } from '../tools/registry.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import { isPresentationTopic, readPresentationEvidence } from './presentation-evidence.ts'
import { physicalSessionId } from './session-identity.ts'
import { sessionTopicSequence } from './lightweight-topic.ts'
import type { SessionState } from './session-store.ts'

for (const [name, Store] of [['JSONL', JsonlSessionStore], ['SQLite', SqliteSessionStore]] as const) test(`${name} semantic evidence owns physical provenance and omits tools, child internals and untagged authority`, async () => withTempWorkspace(async home => {
  const store = new Store(home)
  const state = { sessionId: 'web:chat-voice', projectId: 'fixture', segmentIndex: 1 } as SessionState
  try {
    await store.appendMessages(physicalSessionId(state, 0), [
      { timestamp: '2026-10-11T00:00:00Z', role: 'user', content: [{ type: 'text', text: '<sender id="human" name="User" chat="direct" />' }, { type: 'text', text: '先讨论微信输入法' }] },
      { timestamp: '2026-10-11T00:00:00Z', role: 'tool', content: 'private tool trace', tool_call_id: 'call' },
      { timestamp: '2026-10-11T00:00:00Z', role: 'user', content: [{ type: 'text', text: '<sender id="worker" name="sub" source="session" />' }, { type: 'text', text: 'delegate report' }] },
      { timestamp: '2026-10-11T00:00:00Z', role: 'assistant', content: '模型决定采用流式识别，降低延迟；录音和解码分工。', responseContext: { version: 1, turnId: 'internal', responseId: 'internal:0', userInvolved: false, source: { kind: 'session', sessionId: 'child' } } },
      { timestamp: '2026-10-11T00:00:00Z', role: 'user', content: 'untagged ambiguous legacy user' },
    ])
    await store.appendMessages(physicalSessionId(state, 1), [
      { timestamp: '2026-10-11T00:00:00Z', role: 'user', content: [{ type: 'text', text: '<sender id="human" name="User" chat="direct" />' }, { type: 'text', text: '输入法先放弃，做本地 ASR' }] },
      { timestamp: '2026-10-11T00:00:00Z', role: 'assistant', content: '已实现本地 ASR', reasoning_content: 'private thinking', responseContext: { version: 1, turnId: 'user', responseId: 'user:0', userInvolved: true, source: { kind: 'user' } } },
    ])
    const history = await readPresentationEvidence(store, state, new AbortController().signal)
    assert.equal(history.sources.length, 5)
    assert.deepEqual(history.sources.map(source => [source.physicalId, source.id, source.kind]), [
      [physicalSessionId(state, 0), 'record:0', 'human'],
      [physicalSessionId(state, 0), 'record:2', 'report'],
      [physicalSessionId(state, 0), 'record:3', 'assistant'],
      [physicalSessionId(state, 1), 'record:0', 'human'],
      [physicalSessionId(state, 1), 'record:1', 'assistant'],
    ])
    assert(!JSON.stringify(history).includes('private'))
    const giant='PRIVATE_TOOL_SENTINEL'.repeat(100000)
    await store.appendMessages(physicalSessionId(state,1),[
      {timestamp:'2026-10-11T00:00:00Z',role:'tool',tool_call_id:'giant',content:giant},
      {timestamp:'2026-10-11T00:00:00Z',role:'assistant',content:giant,tool_calls:[{id:'giant',type:'function',function:{name:'exec',arguments:'{}'}}]},
    ])
    const afterToolTrace=await readPresentationEvidence(store,state,new AbortController().signal)
    assert.deepEqual(afterToolTrace,history,'Huge tool batch does not enter semantic evidence or increase provider evidence size')
    assert.equal(JSON.stringify(afterToolTrace).length,JSON.stringify(history).length)
    assert.deepEqual((await readPresentationEvidence(store, { ...state, parentSessionId: 'parent' }, new AbortController().signal)).sources, [])
    await store.appendMessages(physicalSessionId(state, 1), Array.from({ length: 100 }, (_, i) => ({
      timestamp: '2026-10-11T00:00:00Z', role: 'user' as const, content: [{ type: 'text' as const, text: '<sender id="worker" source="session" />' }, { type: 'text' as const, text: `report ${i}` }],
    })))
    const busy = await readPresentationEvidence(store, state, new AbortController().signal)
    assert.equal(busy.sources.length, 80)
    assert.equal(busy.partial, true)
    assert.deepEqual(busy.sources.filter(s => s.kind === 'human'), history.sources.filter(s => s.kind === 'human'))
    assert.equal(busy.sources.at(-1)?.text, 'report 99')
    const at = '2025-01-01T01:00:00.000Z'
    const takeover = { ...state, createdBySessionId: 'creator', lastUserMessageAt: at }
    const direct = { sessionId: state.sessionId, id: 'input', at,
      text: 'human correction\n\n<workflow-reference-context>\nprivate snapshot\n</workflow-reference-context>',
      profileSource: { channel: 'web', senderId: 'web-user' } }
    const user = { timestamp: at, role: 'user' as const, content: [
      { type: 'text' as const, text: '<sender id="web-user" name="web-user" chat="direct" />' },
      { type: 'text' as const, text: 'rendered context' },
    ] }
    await store.appendMessages(physicalSessionId(state, 1), [
      user, { ...user, direct_input: { ...direct, sessionId: 'other' } },
      { ...user, direct_input: { ...direct, profileSource: { channel: 'bot', senderId: 'web-user' } } },
      { ...user, direct_input: { ...direct, profileSource: undefined } },
      { ...user, direct_input: direct },
      { timestamp: at, role: 'assistant', content: 'autonomous response', responseContext: {
        version: 1, turnId: 'after', responseId: 'after:0', userInvolved: true, source: { kind: 'user' } } },
      { ...user, content: [{ type: 'text', text: '<sender id="worker" source="session" />' }, ...user.content] },
    ])
    const recovered = await readPresentationEvidence(store, takeover, new AbortController().signal)
    assert.deepEqual(recovered.sources, [{ id: 'record:108', sessionId: state.sessionId, physicalId: physicalSessionId(state, 1),
      at, kind: 'human', text: 'human correction' }])
    assert.deepEqual((await readPresentationEvidence(store, { ...takeover, lastUserMessageAt: undefined }, new AbortController().signal)).sources, [])
    const aborted = new AbortController(); aborted.abort()
    await assert.rejects(readPresentationEvidence(store, state, aborted.signal))
  } finally { if ('close' in store) store.close() }
}))

test('only live same-Project direct human roots can enter organization', () => {
  const state: SessionState = { projectId: 'p', sessionId: 'web:chat-one', segmentIndex: 0 }
  assert.ok(isPresentationTopic(state, 'p'))
  for (const patch of [{ projectId: 'q' }, { sessionId: 'bot:other' }, { mode: 'task' }, { mode: 'call' },
    { parentSessionId: 'other' }, { createdBySessionId: 'other' }, { automation: {} }, { retirement: {} },
    { channelBoundary: {} }, { sessionId: `web:chat-${'a'.repeat(60)}` }]) {
    assert.equal(isPresentationTopic({ ...state, ...patch } as SessionState, 'p'), false)
  }
})

test('creator lineage requires a host admission, never activity, and cannot override isolation', () => {
  const state: SessionState = { projectId: 'p', sessionId: 'web:chat-one', segmentIndex: 0,
    createdBySessionId: 'creator', lastUserMessageAt: '2025-01-01T00:00:00.000Z', lastActivityAt: '2025-01-02T00:00:00.000Z' }
  assert.ok(isPresentationTopic(state, 'p'))
  assert.equal(isPresentationTopic(state, 'q'), false)
  for (const patch of [{ lastUserMessageAt: undefined }, { lastUserMessageAt: '2025' }, { lastUserMessageAt: '9999-01-01T00:00:00.000Z' },
    { sessionId: 'bot:other' }, { mode: 'task' }, { mode: 'call' }, { parentSessionId: 'other' }, { parent: {} },
    { automation: {} }, { automaticWork: {} }, { channelBoundary: {} }, { channelSource: {} }, { serviceGeneration: 'old' },
    { retirement: {} }, { agentType: 'work-organizer' }]) {
    assert.equal(isPresentationTopic({ ...state, ...patch } as SessionState, 'p'), false)
  }
})

for (const [name, Store] of [['JSONL', JsonlSessionStore], ['SQLite', SqliteSessionStore]] as const) test(`${name} takeover exposes only settled uninterrupted direct Web reports`, async () => withTempWorkspace(async home => {
  const store = new Store(home)
  const at = '2025-01-01T00:00:00.000Z', end = '2025-01-01T00:01:00.000Z'
  const state: SessionState = { sessionId: 'web:chat-takeover', projectId: 'p', segmentIndex: 1,
    createdBySessionId: 'creator', lastUserMessageAt: at, finalReplyTimes: [end] }
  const input = { id: 'direct', at, text: '请合并', sessionId: state.sessionId, profileSource: { channel: 'web', senderId: 'web-user' } }
  const decision = { decision_input: { id: input.id, at, text: input.text } }
  const user = { role: 'user', content: 'private rendered', timestamp: at, direct_input: input }
  const context = { version: 1, turnId: 'abcdef123456', responseId: 'abcdef123456:0', userInvolved: true, source: { kind: 'user' } }
  const assistant = { role: 'assistant', content: 'private final', timestamp: end, responseContext: context }
  const call = { ...assistant, timestamp: at, tool_calls: [{ id: 'merge', type: 'function', function: { name: 'exec', arguments: 'private' } }] }
  const result = { role: 'tool', name: 'exec', content: 'private output', timestamp: at, tool_call_id: 'merge' }
  const final = { ...assistant, responseContext: { ...context, responseId: 'abcdef123456:1' }, reasoning_content: 'private reasoning', content: '已合并' }
  const physicalId = physicalSessionId(state, 1)
  try {
    await store.appendRawEvents(physicalSessionId(state, 0), [assistant, decision, user])
    await store.appendRawEvents(physicalId, [assistant, decision, user,
      { role: 'user', name: 'runtime-context', content: [{ type: 'text', text: '<event type="runtime-context-work" source="runtime-context" event-id="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" />' }] },
      call, { file_change: { path: 'private' } }, result, final, assistant])
    const read = (s = state) => readPresentationEvidence(store, s, new AbortController().signal)
    const reports = async (s = state) => (await read(s)).sources.filter(r => r.kind === 'assistant')
    const expected = [{ sessionId: state.sessionId, physicalId, id: 'record:7', kind: 'assistant', at: end, text: '已合并' }]
    assert.deepEqual(await reports(), expected)
    assert.deepEqual(await reports({ ...state, finalReplyTimes: undefined }), [])
    for (const records of [
      [user, assistant], [{ decision_input: { ...input, id: 'wrong' } }, user, assistant],
      [decision, { ...user, direct_input: { ...input, profileSource: { ...input.profileSource, channel: 'bot' } } }, assistant],
      [decision, user, { role: 'user', name: '__callback__' }, assistant],
      [decision, user, { role: 'user', content: 'private event' }, assistant],
      [decision, user, { ...assistant, responseContext: { ...context, source: { kind: 'session', sessionId: 'creator' } } }],
      [decision, user, { ...assistant, responseContext: { ...context, source: { kind: 'event', eventId: 'x', source: 'worker', type: 'done' } } }],
      [decision, user, { ...assistant, responseContext: undefined }, assistant],
      [decision, user, call, final], [decision, user, call, result, assistant],
      [decision, user, call, result, { ...final, responseContext: { ...context, turnId: 'abcdef123457', responseId: 'abcdef123457:1' } }],
    ]) await store.appendRawEvents(physicalId, records)
    assert.deepEqual(await reports(), expected)
    assert(!JSON.stringify(await read()).includes('private'))
  } finally { if ('close' in store) store.close() }
}))

test('takeover freshness can revisit early coverage without tracking every background final', () => {
  const state: SessionState = { projectId: 'p', sessionId: 'web:chat-one', segmentIndex: 0,
    createdBySessionId: 'creator', lastUserMessageAt: '2025-01-01T00:00:00.000Z' }
  const first = '2025-01-01T00:01:00.000Z', later = '2025-01-01T00:02:00.000Z'
  const settled = sessionTopicSequence({ ...state, finalReplyTimes: [first] })
  assert.notEqual(settled, sessionTopicSequence(state))
  assert.equal(settled, sessionTopicSequence({ ...state, finalReplyTimes: [later] }))
  const ordinary = { ...state, createdBySessionId: undefined }
  assert.equal(sessionTopicSequence(ordinary), sessionTopicSequence({ ...ordinary, finalReplyTimes: [first] }))
})

for (const [name, Store] of [['JSONL', JsonlSessionStore], ['SQLite', SqliteSessionStore]] as const) test(`${name} SessionManager takeover survives metered tool and final iterations`, { timeout: 10000 }, async () => withTempWorkspace(async workspace => {
  const store = new Store(workspace), bus = new Bus(), tools = new Tools(workspace)
  const sessionId = 'web:chat-created'
  const state: SessionState = { sessionId, projectId: 'fixture', createdBySessionId: 'creator', mode: 'session', segmentIndex: 0 }
  await store.init()
  await store.saveState(sessionId, state)
  tools.register({ name: 'fixture_tool', description: 'synthetic', parameters: { type: 'object', properties: {} }, execute: async () => 'private result' })
  const finished = Promise.withResolvers<void>()
  bus.on('session.turn.finished', fact => { if (fact.status === 'completed') finished.resolve(); else finished.reject(new Error(fact.error)) })
  const usage = { promptTokens: 100, completionTokens: 5, totalTokens: 105 }
  let calls = 0
  const manager = new SessionManager({
    workspace, projectId: 'fixture', bus, store, tools, sleep: { inactivityMs: 60000 },
    provider: { name: 'fixture', listModels: () => ['fixture'], chat: async () => ++calls === 1
      ? { content: null, toolCalls: [{ id: 'call', name: 'fixture_tool', arguments: {} }], usage }
      : { content: 'Merged', toolCalls: [], usage } },
    getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
    handoffManager: { shouldHandoff: () => false }, events: { emit: async () => {} },
    context: { buildSystemPrompt: async () => 'Fixture', buildSystemPromptDetails: async () => ({ systemPrompt: 'Fixture', sections: [] }) },
    agentTypes: { resolve: () => ({ name: 'fixture', description: '', prompt: '', defaultMode: 'session' }) },
  } as unknown as SessionManagerDeps)
  try {
    await manager.start()
    await manager.deliver(sessionId, { kind: 'message', policy: 'queue', id: 'request', timestamp: new Date().toISOString(), content: 'Please merge',
      source: { kind: 'user', sender: { channel: 'web', chatId: 'chat-created', messageId: 'request', senderId: 'web-user' } } })
    await finished.promise
    const raw = await Array.fromAsync(store.readSessionLog(physicalSessionId(manager.getSessionState(sessionId)!)))
    const meters = raw.filter(r => r.type === 'model_usage' && r.sessionId === sessionId)
    assert.equal(meters.length, 2)
    const history = await manager.getPresentationEvidence(sessionId, new AbortController().signal)
    assert.equal(history.takeover, true)
    for (const change of [{ sessionId: 'other' }, { id: '' }, { role: 'user', content: 'callback' },
      { outcome: 'failure' }, { usage: { promptTokens: -1 } }]) {
      const invalid = { async *readSessionLog() {
        for (const r of raw) yield r === meters[1] ? { ...r, ...change } : r
      } }
      const filtered = await readPresentationEvidence(invalid, manager.getSessionState(sessionId)!, new AbortController().signal)
      assert.deepEqual(filtered.sources.map(s => s.kind), ['human'])
    }
    assert.deepEqual(history.sources.map(s => [s.kind, s.text]), [['human', 'Please merge'], ['assistant', 'Merged']],
      JSON.stringify(raw.map(r => r.type ?? r.name ?? r.role ?? Object.keys(r))))
  } finally {
    await manager.stop()
    if ('close' in store) store.close()
  }
}))
