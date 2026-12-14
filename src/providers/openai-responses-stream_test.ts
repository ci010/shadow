import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { openaiResponses } from './openai-responses.ts'
import { withStreamObserver, type ProviderDelta } from './streaming.ts'

const call = { type: 'function_call', name: 'inspect', call_id: 'call_1', arguments: '' }
const start = { type: 'response.output_item.added', output_index: 2, item: call }
const completed = { type: 'response.completed', response: { status: 'completed' } }

function observe(t: TestContext, events: unknown[]) {
  const deltas: ProviderDelta[] = []
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  }))
  const result = withStreamObserver((event: ProviderDelta) => { deltas.push(event) }, () => openaiResponses({
    url: 'https://synthetic.invalid/responses', apiKey: 'synthetic', model: 'test', messages: [], tools: [],
  }))
  return { deltas, result }
}

test('Responses previews public deltas in wire order without replaying done snapshots', async t => {
  const reasoning = { type: 'reasoning', encrypted_content: 'opaque', summary: [] }
  const message = { type: 'message', id: 'm', status: 'completed', role: 'assistant', content: [] }
  const { deltas, result } = observe(t, [
    { type: 'response.output_item.added', output_index: 0, item: reasoning },
    { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'private' },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Plan' },
    { type: 'response.reasoning_summary_text.done', output_index: 0, summary_index: 0, text: 'Plan' },
    { type: 'response.output_item.done', output_index: 0,
      item: { ...reasoning, summary: [{ type: 'summary_text', text: 'Plan' }] } },
    { type: 'response.output_item.added', output_index: 1, item: message },
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'Checking' },
    { type: 'response.output_text.done', output_index: 1, content_index: 0, text: 'Checking' },
    start,
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{' },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '}' },
    { type: 'response.function_call_arguments.done', output_index: 2, arguments: '{}' },
    { type: 'response.output_item.done', output_index: 2, item: { ...call, arguments: '{"final":true}' } },
    completed,
  ])
  const response = await result
  assert.deepEqual(deltas, [
    { type: 'summary', text: 'Plan' },
    { type: 'text', text: 'Checking' },
    { type: 'tool', index: 2, name: 'inspect' },
    { type: 'tool', index: 2, argumentsDelta: '{' },
    { type: 'tool', index: 2, argumentsDelta: '}' },
    { type: 'tool', index: 2, done: true },
  ])
  assert.equal(response.content, 'Checking')
  assert.equal(response.reasoningText, 'Plan')
  assert.deepEqual(response.toolCalls, [{ id: 'call_1', name: 'inspect', arguments: { final: true } }])
})

test('Responses tool previews do not turn truncated streams into completed calls', async t => {
  const { deltas, result } = observe(t, [start, { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{}' }])
  await assert.rejects(result, /stream ended before response.completed/)
  assert.deepEqual(deltas, [{ type: 'tool', index: 2, name: 'inspect' }, { type: 'tool', index: 2, argumentsDelta: '{}' }])
})

test('Responses validates final tool arguments even after generation ends', async t => {
  const { deltas, result } = observe(t, [start,
    { type: 'response.output_item.done', output_index: 2, item: { ...call, arguments: '[]' } }, completed])
  await assert.rejects(result, /function arguments must be a JSON object/)
  assert.deepEqual(deltas, [{ type: 'tool', index: 2, name: 'inspect' }, { type: 'tool', index: 2, done: true }])
})
