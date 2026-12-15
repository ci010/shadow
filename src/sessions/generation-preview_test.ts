import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Bus } from '../bus/bus.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { measureProviderAttempt, observeResponseMode } from '../providers/request-meter.ts'
import { emitDelta, streamRequested } from '../providers/streaming.ts'
import { isGenerationEvent, previewLimits, type GenerationEvent } from '../shared/generation-preview.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { BaseSession } from './base-session.ts'
import { GenerationDraft, canPreviewGeneration, writeContentPrefix } from './generation-preview.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

test('write preview only decodes top-level content; ignores escaped keys, nested objects and other fields', () => {
  assert.equal(writeContentPrefix('{"path":"private", "content":"title\\n\\u4e2d\\u6'), 'title\n中')
  assert.equal(writeContentPrefix('{"match":"hidden", "content":"\\\"abc\\\\xyz", "other":"secret"}'), '"abc\\xyz')
  assert.equal(writeContentPrefix('{"match":"\\\"content\\\": \\\"secret\\\""}'), undefined)
  assert.equal(writeContentPrefix('{"wrong":{"content":"private"}}'), undefined)
  assert.equal(writeContentPrefix('{"content":"' + 'a'.repeat(9000))?.length, previewLimits.write)
})

test('only Web and Web-owned foreground task sessions are previewed', () => {
  const state = { sessionId: 'web:chat-test', segmentIndex: 0 }
  assert.equal(canPreviewGeneration(state, 'web'), true)
  assert.equal(canPreviewGeneration(state, 'qq'), false)
  assert.equal(canPreviewGeneration({ ...state, mode: 'call' }, 'web'), false)
  const task = { ...state, sessionId: 'virtual:task', mode: 'task' as const, workspaceRoot: state.sessionId }
  assert.equal(canPreviewGeneration(task, 'virtual'), true)
  assert.equal(canPreviewGeneration({ ...task, workspaceRoot: 'discord:other' }, 'virtual'), false)
})

test('snapshot only advances on flush; retry, video continuation and abort discard partial output', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: GenerationEvent[] = []
  const controller = new AbortController()
  using draft = new GenerationDraft('turn', 'response', e => events.push(e), controller.signal)
  await draft.observe(async () => {
    await assert.rejects(measureProviderAttempt(async () => {
      emitDelta({ type: 'text', text: 'abandoned' })
      throw new Error('retry')
    }))
    assert.equal(draft.snapshot, undefined)
    await measureProviderAttempt(async () => {
      emitDelta({ type: 'summary', text: 'public' })
      emitDelta({ type: 'text', text: 'abc' })
      emitDelta({ type: 'tool', index: 1, name: 'other', argumentsDelta: 'private' })
      emitDelta({ type: 'tool', index: 2, name: 'write', argumentsDelta: '{"path":"private","content":"visible' })
      assert.equal(draft.snapshot?.sequence, 1)
      assert.equal(draft.snapshot?.text, '')
      t.mock.timers.tick(81)
      assert.equal(draft.snapshot?.sequence, 2)
      assert.equal(draft.snapshot?.text, 'abc')
      assert.equal(draft.snapshot?.tools[1].preview, 'visible')
      assert.equal(draft.snapshot?.tools[0].characters, 7)
      assert.doesNotMatch(JSON.stringify(events), /private/)
    })
    await measureProviderAttempt(async () => {
      assert.equal(draft.snapshot, undefined)
      emitDelta({ type: 'text', text: 'z'.repeat(previewLimits.text + 10) })
      for (let i = 0; i < 200; i++) emitDelta({ type: 'tool', index: i, name: 'x' })
      t.mock.timers.tick(81)
      const latest = events.at(-1)!
      assert.ok(latest.kind === 'delta' && latest.preview.truncated && latest.preview.tools.length === previewLimits.tools)
      controller.abort()
      emitDelta({ type: 'text', text: 'late' })
      t.mock.timers.tick(81)
    })
  })
  assert.deepEqual(events.map(e => e.kind), ['snapshot', 'clear', 'snapshot', 'delta', 'clear', 'snapshot', 'delta', 'clear'])
  assert.equal(new Set(events.flatMap(e => e.kind === 'snapshot' ? e.preview.attemptId : [])).size, 3)
  assert.ok(events.every(isGenerationEvent))
  assert.ok(events.every(event => !('committed' in event)))
})

test('only explicit commit marks the single terminal clear for history handoff', async () => {
  for (const mode of ['commit', 'close', 'abort'] as const) {
    const events: GenerationEvent[] = []
    const controller = new AbortController()
    using draft = new GenerationDraft('turn', 'response', e => events.push(e), controller.signal)
    await draft.observe(async () => {
      emitDelta({ type: 'tool', index: 0, name: 'read' })
      if (mode === 'abort') controller.abort()
      else draft[mode]()
      draft.commit()
      emitDelta({ type: 'text', text: 'late' })
    })
    assert.equal(draft.snapshot, undefined)
    assert.deepEqual(events.map(e => e.kind), ['snapshot', 'clear'])
    const clear = events[1]
    assert.ok(clear.kind === 'clear' && isGenerationEvent(clear))
    assert.equal(clear.committed, mode === 'commit' ? true : undefined)
    assert.equal(isGenerationEvent({ ...clear, committed: false }), false)
    assert.equal(isGenerationEvent({ ...clear, committed: 'true' }), false)
  }
})

test('write metadata is bounded, counts past prefix and never leaks a partial path or other arguments', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: GenerationEvent[] = []
  using draft = new GenerationDraft('turn', 'response', e => events.push(e), new AbortController().signal)
  await draft.observe(async () => {
    emitDelta({ type: 'tool', index: 0, name: 'write', argumentsDelta: '{"path":"C:\\\\private.txt' })
    assert.equal(draft.snapshot?.tools[0].basename, undefined)
    const tail = '\\\\file.ts","match":"hidden","content":"\\u4e2d\\r\\n' + 'x'.repeat(20000) + '\\nend\\n"}'
    for (const char of tail) emitDelta({ type: 'tool', index: 0, argumentsDelta: char })
    emitDelta({ type: 'tool', index: 1, name: 'write', argumentsDelta: '{"content":"a","path":"/private/file.vue"}' })
    emitDelta({ type: 'tool', index: 2, name: 'write', argumentsDelta: '{"path":"/private/.env.local"}' })
    emitDelta({ type: 'tool', index: 3, name: 'exec', argumentsDelta: '{"path":"hidden.ts","content":"hidden"}' })
    t.mock.timers.tick(81)
    const [first, second, third, fourth] = draft.snapshot!.tools
    assert.equal(first.basename, 'file.ts')
    assert.equal(first.preview?.length, previewLimits.write)
    assert.equal(first.preview?.slice(0, 3), '中\r\n')
    assert.equal(first.previewTruncated, true)
    assert.equal(first.lines, 3)
    assert.equal(second.basename, 'file.vue')
    assert.equal(second.lines, 1)
    assert.equal(third.basename, undefined)
    assert.equal(fourth.basename, undefined)
    assert.doesNotMatch(JSON.stringify(events), /hidden|private|env\.local/)
    assert.ok(events.every(isGenerationEvent))
    for (const tool of [{ ...first, basename: '../file.ts' }, { ...first, lines: -1 }, { ...first, name: 'exec' }]) {
      assert.equal(isGenerationEvent({ event: 'generation', kind: 'snapshot', preview: { ...draft.snapshot, tools: [tool] } }), false)
    }
  })
})

class StreamingSession extends BaseSession {
  override async appendMessages(...args: Parameters<BaseSession['appendMessages']>) {
    // Session may await compaction here before history becomes authoritative.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(this.generationPreview?.text, 'partial')
    await super.appendMessages(...args)
    assert.equal(this.generationPreview, undefined)
  }
  run(signal: AbortSignal) {
    return this.runLlmLoop({ sessionId: this.id, physicalSessionId: this.physicalSessionId, channel: 'web', chatId: 'chat-fixture',
      senderId: 'user', messageId: 'fixture', tools: this.tools, signal }, { model: 'fixture', contextWindow: 128000, temperature: 0 }, signal)
  }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: previews precede final, are never persisted and cannot trigger tool execution`, async () => withTempWorkspace(async home => {
    const store = new Store(join(home, '.sessions'))
    await store.init()
    try {
      const bus = new Bus()
      const tools = new Tools(home)
      let executed = 0
      tools.register({ name: 'write', description: 'test', parameters: { type: 'object', properties: {} }, async execute() { executed++; return 'ok' } })
      const order: string[] = []
      const provider: LLMProvider = { name: 'fixture', listModels: () => [], chat: async () => measureProviderAttempt(async () => {
        assert.ok(streamRequested())
        observeResponseMode('stream')
        emitDelta({ type: 'text', text: 'partial' })
        emitDelta({ type: 'tool', name: 'write', argumentsDelta: '{"content":"partial', index: 0 })
        assert.equal(executed, 0)
        assert.equal(order[0], 'snapshot')
        return { content: 'confirmed', toolCalls: [], usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } }
      }) }
      const sessionId = 'web:chat-fixture'
      const session = new StreamingSession(home, sessionId, { sessionId, mode: 'session', segmentIndex: 0 },
        [{ role: 'user', content: 'test' }], provider, new SessionTools(tools, home), bus, store)
      bus.on('session.generation', event => { order.push(event.payload.kind) })
      bus.on('message.outbound', event => { order.push(String(event.content)) })
      assert.equal(await session.run(new AbortController().signal), 'confirmed')
      assert.equal(session.generationPreview, undefined)
      assert.deepEqual(order, ['snapshot', 'clear', 'confirmed'])
      assert.equal(executed, 0)
      const records = await Array.fromAsync(store.readSessionLog(session.physicalSessionId))
      assert.doesNotMatch(JSON.stringify(records), /partial|session\.generation/)
      assert.equal(records.filter(row => row.role === 'assistant').length, 1)
      const usage = records.find(row => row.type === 'model_usage')
      assert.ok(usage && JSON.stringify(usage).includes('firstToolMs'))
    } finally { store.close?.() }
  }))
}
