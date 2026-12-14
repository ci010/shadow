import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AnthropicProvider } from './anthropic.ts'
import { readMessagesStream } from './anthropic-stream.ts'
import { measureLogicalRequest, requestMeter } from './request-meter.ts'
import { withStreamObserver, type ProviderDelta } from './streaming.ts'

const provider = new AnthropicProvider({ apiKey: 'fixture', baseUrl: 'https://fixture.invalid' })
const chat = (signal?: AbortSignal) => provider.chat([], [], { model: 'requested', signal })
const headers = { 'content-type': 'text/event-stream; charset=utf-8' }
const start = { type: 'message_start', message: { model: 'actual', usage: {
  input_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, output_tokens: 1,
} } }
const tool = { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'abc', name: 'lookup', input: {} } }
const args = (partial_json: string) => ({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json } })
const stop = (index: number) => ({ type: 'content_block_stop', index })
const end = { type: 'message_stop' }
const complete = [
  start,
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'private' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: ' thoughts' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque' } },
  stop(0),
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Hi' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '你好' } },
  stop(1), tool, args('{"x":'), args('1}'), stop(2),
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }, end,
]
function sse(events: { type: string }[]) {
  return new Response(events.map(frame => `event: ${frame.type}\r\ndata: ${JSON.stringify(frame)}\r\n\r\n`).join(''), { headers })
}

for (const route of ['anthropic', 'deepseek-account'] as const) {
  test(`${route}: emits text/tool previews without thinking; commits only complete tools`, async t => {
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      assert.equal(JSON.parse(String(init.body)).stream, true)
      return sse(complete)
    })
    const events: ProviderDelta[] = []
    const meter = requestMeter()
    const result = await measureLogicalRequest(meter, () => withStreamObserver(e => events.push(e), () => route === 'anthropic'
      ? chat() : readMessagesStream(sse(complete), 'requested', new AbortController().signal, route)))
    if (route === 'anthropic') {
      assert.equal(meter.attempts[0].mode, 'stream')
      assert.equal(typeof meter.attempts[0].firstTextMs, 'number')
      assert.equal(typeof meter.attempts[0].firstToolMs, 'number')
      assert.ok(meter.attempts[0].firstToolMs! >= meter.attempts[0].firstTextMs!)
    }
    assert.deepEqual(events, [
      { type: 'text', text: 'Hi' }, { type: 'text', text: '你好' },
      { type: 'tool', index: 2, name: 'lookup' },
      { type: 'tool', index: 2, argumentsDelta: '{"x":' }, { type: 'tool', index: 2, argumentsDelta: '1}' },
      { type: 'tool', index: 2, done: true },
    ])
    assert.equal(result.content, 'Hi你好')
    assert.equal(result.model, 'actual')
    assert.equal(result.reasoningContent, route === 'anthropic' ? undefined : 'private thoughts')
    assert.deepEqual(result.toolCalls, [{ id: 'abc', name: 'lookup', arguments: { x: 1 } }])
    assert.deepEqual(result.usage, { promptTokens: 6, completionTokens: 4, totalTokens: 10, cachedTokens: 2, cacheWriteTokens: 1,
      ...(route === 'deepseek-account' ? { costIncomplete: true } : {}) })
  })
}

test('Anthropic: interleaved tool arguments belong to their block, including initial input', async t => {
  const second = { ...tool, index: 3, content_block: { ...tool.content_block, id: 'def', input: { y: 2 } } }
  t.mock.method(globalThis, 'fetch', async () => sse([start, tool, second, args('{"x":1}'), stop(3), stop(2), end]))
  const events: ProviderDelta[] = []
  const result = await withStreamObserver(e => events.push(e), chat)
  assert.deepEqual(result.toolCalls.map(c => c.arguments), [{ x: 1 }, { y: 2 }])
  assert.deepEqual(events.filter(e => e.type === 'tool' && e.argumentsDelta), [
    { type: 'tool', index: 2, argumentsDelta: '{"x":1}' },
    { type: 'tool', index: 3, argumentsDelta: '{"y":2}' },
  ])
})

test('Anthropic: requests streaming only with observer and accepts JSON fallback', async t => {
  const requests: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).stream)
    return Response.json({ content: [{ type: 'text', text: 'ok' }] })
  })
  const plain = await chat()
  assert.equal(plain.content, 'ok')
  const meter = requestMeter()
  assert.deepEqual(await measureLogicalRequest(meter, () => withStreamObserver(() => {}, chat)), plain)
  assert.deepEqual(requests, [undefined, true])
  assert.equal(meter.attempts[0].mode, 'nonstream')
  assert.equal(meter.attempts[0].firstTextMs, undefined)
})

test('Anthropic: fallback JSON rejects truncated tool calls', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ content: [tool.content_block], stop_reason: 'max_tokens' }))
  await assert.rejects(withStreamObserver(() => {}, chat), /truncated/)
})

test('Anthropic: errors, truncation and malformed tool JSON never complete calls', async t => {
  const streams = [
    complete.slice(0, -1), [start, tool, end], [start, tool, args('{'), stop(2), end],
    [start, tool, args('[]'), stop(2), end],
    [start, tool, stop(2), { ...tool, index: 3 }, stop(3), end],
    [start, tool, stop(2), { type: 'message_delta', usage: { output_tokens: -1 } }, end],
    [start, tool, stop(2), { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, end],
    [start, tool, stop(2), { type: 'error', error: { message: 'private' } }],
  ]
  let request = 0
  t.mock.method(globalThis, 'fetch', async () => sse(streams[request++]))
  const events: ProviderDelta[] = []
  for (let i = 0; i < streams.length; i++) {
    await assert.rejects(withStreamObserver(e => events.push(e), chat),
      error => error instanceof Error && !error.message.includes('private'))
  }
  assert.equal(request, streams.length)
  assert.ok(!events.some(e => e.type === 'tool' && e.done))
})

test('Anthropic: abort interrupts a pending SSE read and cancels the body', async t => {
  const controller = new AbortController()
  let cancelled = false
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(complete.slice(0, 6).map(f => `data: ${JSON.stringify(f)}\n\n`).join(''))) },
    cancel() { cancelled = true },
  }), { headers }))
  const reason = new Error('stop request')
  await assert.rejects(withStreamObserver(() => controller.abort(reason), () => chat(controller.signal)), reason)
  assert.ok(cancelled)
})
