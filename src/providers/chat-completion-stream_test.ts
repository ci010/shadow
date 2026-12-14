import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openaiChat } from './openai-compatible.ts'
import { requestMeter, measureLogicalRequest } from './request-meter.ts'
import { withStreamObserver, type ProviderDelta } from './streaming.ts'

const request = { url: 'https://synthetic.invalid/chat/completions', apiKey: 'synthetic',
  model: 'gemini-synthetic', providerName: 'copilot', messages: [], tools: [] }
const headers = { 'content-type': 'text/event-stream; charset=utf-8' }
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`
const choice = (delta: unknown, finish_reason: string | null = null) =>
  frame({ choices: [{ index: 0, delta, finish_reason }] })
const done = 'data: [DONE]\r\n\r\n'
const call = (index: number, id: string, name: string, args: string) => ({ index, id, function: { name, arguments: args } })
const tool = choice({ tool_calls: [call(0, 'a', 'read', '{}')] })
const finish = choice({}, 'tool_calls')
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }

test('Copilot Gemini streams before finish, orders interleaved tools, waits for late usage', async t => {
  let source!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller } })
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const sent = JSON.parse(String(init.body))
    assert.equal(sent.stream, true)
    assert.deepEqual(sent.stream_options, { include_usage: true })
    return new Response(body, { headers })
  })
  const events: ProviderDelta[] = []
  const first = Promise.withResolvers<void>()
  const meter = requestMeter()
  const result = measureLogicalRequest(meter, () => withStreamObserver((event: ProviderDelta) => {
    events.push(event)
    if (event.type === 'text') first.resolve()
  }, () => openaiChat(request)))
  const bytes = new TextEncoder().encode(': keepalive\r\n\r\n' + frame({ model: 'actual', choices: [] }) +
    choice({ reasoning_text: 'private', reasoning: 'private', content: '好' }) +
    choice({ content: '!', tool_calls: [call(1, 'b', 'list', '{}'), call(0, 'a', 're', '{"n":')] }) +
    choice({ tool_calls: [{ index: 0, function: { name: 'ad', arguments: '1}' } }] }) + finish)
  for (const byte of bytes) source.enqueue(Uint8Array.of(byte))
  await Promise.race([first.promise, result.then(() => assert.fail('returned before terminal'))])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(events.some(e => e.type === 'tool' && e.done), false)
  source.enqueue(new TextEncoder().encode(frame({ choices: [], usage: { ...usage, prompt_tokens_details: { cached_tokens: 4 } } }) + done))
  source.close()
  assert.deepEqual(await result, {
    model: 'actual', content: '好!', reasoningText: 'private', reasoningContent: null,
    toolCalls: [{ id: 'a', name: 'read', arguments: { n: 1 } }, { id: 'b', name: 'list', arguments: {} }],
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 4 },
  })
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(meter.attempts[0].mode, 'stream')
  assert.equal(typeof meter.attempts[0].firstTextMs, 'number')
  assert.equal(typeof meter.attempts[0].firstToolMs, 'number')
  assert.doesNotMatch(JSON.stringify(events), /private/)
  assert.deepEqual(events.filter(e => e.type === 'tool' && e.done), [
    { type: 'tool', index: 0, name: 'read', done: true }, { type: 'tool', index: 1, name: 'list', done: true },
  ])
})

test('DeepSeek replay, Agnes display and OpenRouter explicit public summaries stay separate', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    choice({ reasoning_content: 'sec' }) + choice({ reasoning_content: 'ret', reasoning_details: [
      { type: 'reasoning.text', text: 'secret' }, { type: 'reasoning.summary', summary: 'public' },
    ] }) + choice({ content: 'answer' }, 'stop') + frame({ choices: [], usage: { ...usage, prompt_cache_hit_tokens: 0 } }) + done,
    { headers }))
  for (const providerName of ['deepseek', 'agnes', 'openrouter']) {
    const events: ProviderDelta[] = []
    const result = await withStreamObserver((e: ProviderDelta) => events.push(e), () => openaiChat({ ...request, providerName }))
    assert.equal(result.reasoningContent, providerName === 'agnes' ? null : 'secret')
    assert.equal(result.reasoningText, providerName === 'agnes' ? 'secret' : null)
    assert.equal(result.usage?.cachedTokens, 0)
    assert.deepEqual(events, [{ type: 'summary', text: 'public' }, { type: 'text', text: 'answer' }])
  }
})

test('ignored stream uses same JSON body without a second inference; opt-out stays unchanged', async t => {
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return Response.json({ choices: [{ message: { content: 'Done', reasoning: 'display' } }], usage })
  })
  const baseline = await openaiChat(request)
  const meter = requestMeter()
  const events: ProviderDelta[] = []
  const result = await measureLogicalRequest(meter, () => withStreamObserver((e: ProviderDelta) => events.push(e), () => openaiChat(request)))
  assert.deepEqual(result, baseline)
  assert.deepEqual(events, [])
  assert.deepEqual(bodies.map(b => b.stream), [undefined, true])
  assert.equal('stream_options' in bodies[0], false)
  assert.equal(meter.attempts[0].mode, 'nonstream')
})

test('ignored stream carrying a failed finish never returns JSON tools', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{
    message: { tool_calls: [call(0, 'a', 'read', '{}')] }, finish_reason: 'length',
  }] }))
  await assert.rejects(withStreamObserver(() => {}, () => openaiChat(request)), /Incomplete Chat Completions/)
  assert.equal(fetch.mock.callCount(), 1)
})

test('truncated, malformed, filtered and failed streams never finalize tools or retry', async t => {
  let wire = ''
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(wire, { headers }))
  const cases = [tool + finish, tool + done, done, tool + finish + 'data: broken\n\n' + done,
    tool + frame({ error: { message: 'secret' } }) + done, tool + 'event: error\ndata: secret\n\n',
    tool + finish + frame({ choices: [], usage: { ...usage, total_tokens: -1 } }) + done,
    tool + finish + choice({ content: 'unexpected' }) + done,
    ...['length', 'content_filter', 'error', 'insufficient_system_resource'].map(reason => tool + choice({}, reason) + done),
    ...[call(1, 'b', 'bad', '{'), call(1, 'a', 'duplicate', '{}'), call(1e9, 'b', 'large', '{}'),
      call(1, '', 'missing', '{}'), call(1, 'b', 'bad', '[]')].map(c => tool + choice({ tool_calls: [c] }) + finish + done)]
  for (wire of cases) {
    const events: ProviderDelta[] = []
    await assert.rejects(withStreamObserver((e: ProviderDelta) => events.push(e), () => openaiChat(request)), /Invalid Chat Completions stream/)
    assert.equal(events.some(e => e.type === 'tool' && e.done), false)
  }
  assert.equal(fetch.mock.callCount(), cases.length)
})

test('stream transport failure uses the shared bounded retry policy; abort interrupts a stalled stream', async t => {
  const controller = new AbortController()
  let broken = true
  let cancelled = false
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(source) {
      if (broken) source.error(new TypeError('terminated'))
      else source.enqueue(new TextEncoder().encode(choice({ content: 'partial' })))
    },
    cancel() { cancelled = true },
  }), { headers }))
  const interrupted = new AbortController()
  const warning = t.mock.method(console, 'warn', () => interrupted.abort(new Error('retry scheduled')))
  await assert.rejects(withStreamObserver(() => {}, () => openaiChat({ ...request, signal: interrupted.signal })), /retry scheduled|aborted/i)
  assert.equal(warning.mock.callCount(), 1)
  warning.mock.restore()
  broken = false
  const partial = Promise.withResolvers<void>()
  const pending = withStreamObserver(() => partial.resolve(), () => openaiChat({ ...request, signal: controller.signal }))
  await Promise.race([partial.promise, pending.then(() => assert.fail('returned before terminal'))])
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(fetch.mock.callCount(), 2)
})
