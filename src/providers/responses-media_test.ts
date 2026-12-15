import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { CopilotProvider, type CopilotAuthenticator } from './copilot.ts'
import { openaiResponses } from './openai-responses.ts'
import type { MediaRequest, NativeMedia } from './native-media.ts'
import type { ChatMessage } from './provider.ts'

const model = 'gpt-6.3-astra'
const audio_url = 'data:audio/wav;base64,YWJj'
const audio: NativeMedia = { kind: 'audio', read: async () => ({ kind: 'audio', audio_url }) }
const meta = { duration_seconds: 2, width: 128, height: 96, source_fps: 24, has_audio: true }
const metadata = { type: 'video_metadata_call', id: 'vm_1', call_id: 'meta', execution: 'client', video_id: 'video_1' }
const read = { type: 'video_read_call', id: 'vr_1', call_id: 'read', status: 'completed', execution: 'client', video_id: 'video_1',
  start_seconds: 0, end_seconds: 1, modalities: ['frames', 'audio'], compression: 0.05,
  frames: { fps: 1, crop: { x: 2, y: 4, width: 110, height: 86 }, size: { width: 64, height: 48 } } }
const fn = { type: 'function_call', call_id: 'tool', name: 'inspect', arguments: '{}' }
const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'opaque' }
const message = { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done' }] }
const defaults = { url: 'https://synthetic.invalid/responses', apiKey: 'synthetic', model, providerName: 'copilot', tools: [], messages: [] }
function reply(output: unknown[], input_tokens = 10) {
  const response = { status: 'completed', model, output, usage: { input_tokens, input_tokens_details: { cached_tokens: 0 },
    output_tokens: 1, total_tokens: input_tokens + 1 } }
  return new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}
function fixture(t: TestContext, responses: Response[]) {
  const requests: Array<{ input: any[], tools: unknown[], include: string[], store: boolean }> = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [model, 'gpt-6.2-astra'].map(id => ({ id, supported_endpoints: ['/responses', '/chat/completions'] })) })
    assert.equal(url, defaults.url)
    const body = JSON.parse(typeof init.body === 'string' ? init.body : gunzipSync(init.body as Buffer).toString())
    if (/input_audio|input_video_reference/.test(JSON.stringify(body.input))) assert.equal(init.redirect, 'error')
    requests.push(body)
    const response = responses.shift()
    assert.ok(response)
    return response
  })
  const provider = new CopilotProvider({ getRevision: () => 1, readModelsCache: () => ({ models: [{ id: model }] }),
    getApiBase: () => 'https://synthetic.invalid', getApiKey: async () => 'synthetic', writeModelsCache() {}, clearApiKey() {},
  } as unknown as CopilotAuthenticator)
  return { requests, provider }
}

test('Copilot appends ephemeral media after completed pairs, replays ordered calls and prices each round once', async t => {
  const first = [reasoning, metadata, fn]
  const last = { ...fn, call_id: 'reissued' }
  const { requests, provider } = fixture(t, [reply(first, 200000), reply([read], 272001), reply([last])])
  const frames = [{ timestamp_seconds: 0, image_url: 'data:image/jpeg;base64,YWJj' }]
  const sound = { start_seconds: 0, audio_url }
  const specs: MediaRequest[] = []
  const video: NativeMedia = { kind: 'video', read: async spec => {
    specs.push(spec)
    return spec.kind === 'metadata' ? { kind: 'metadata', ...meta } : { kind: 'read', frames, audio: sound }
  } }
  const messages: ChatMessage[] = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'old', content: 'file' },
  ]
  const history = structuredClone(messages)
  let rounds = 0
  const result = await provider.chat(messages, [{ type: 'function', function: { name: 'inspect', description: 'inspect', parameters: { type: 'object', properties: {} } } }],
    { model, nativeMedia: [video, audio], onNativeMediaRound() { rounds++ } })
  assert.equal(rounds, 2)
  assert.deepEqual(messages, history)
  const [a, b, c] = requests
  assert.deepEqual(a.input.map(i => i.type), ['function_call', 'function_call_output', 'message'])
  assert.deepEqual(a.input[2].content[1], { type: 'input_video_reference', execution: 'client', video_id: 'video_1' })
  assert.deepEqual(a.input[2].content[3], { type: 'input_audio', audio_url })
  assert.match(a.input[2].content[2].text, /2 of 2.*untrusted/)
  assert.deepEqual(a.tools.at(-1), { type: 'video_read', execution: 'client' })
  assert.deepEqual(c.tools, a.tools)
  assert.equal(c.store, false)
  assert.deepEqual(c.include, ['reasoning.encrypted_content'])
  assert.deepEqual(b.input.slice(0, -1), [...a.input, ...first, { type: 'video_metadata_call_output', call_id: 'meta', execution: 'client', output: meta }])
  assert.match(b.input.at(-1).output, /^Not executed/)
  assert.deepEqual(c.input, [...b.input, read, { type: 'video_read_call_output', execution: 'client', call_id: 'read', status: 'completed', output: { frames, audio: sound } }])
  assert.deepEqual(specs, [{ kind: 'metadata' }, { kind: 'read', start_seconds: 0, end_seconds: 1, modalities: read.modalities, frames: read.frames }])
  assert.deepEqual(result.toolCalls, [{ id: 'reissued', name: 'inspect', arguments: {} }])
  assert.doesNotMatch(JSON.stringify(result), /opaque|video_|data:/)
  assert.equal(result.usage?.totalTokens, 472014)
  assert.equal(result.contextUsage?.promptTokens, 10)
  assert.equal(result.usage?.cachedTokens, 0)
  assert.ok(Math.abs(result.usage!.costs![0].amount - (200010 * 8 + 272001 * 16 + 140) / 10000) < 1e-9)
})

test('text, video, audio and text keep one Responses schema; only current video handles execute', async t => {
  const { provider, requests } = fixture(t, [reply([message]), reply([metadata]), reply([message]),
    reply([message]), reply([message]), reply([metadata]), reply([metadata])])
  let reads = 0
  const video: NativeMedia = { kind: 'video', async read() { reads++; return { kind: 'metadata', ...meta } } }
  const messages: ChatMessage[] = [{ role: 'user', content: 'Inspect current attachments only.' }]
  const send = (nativeMedia?: NativeMedia[]) => provider.chat(messages, [], { model, nativeMedia })
  await send()
  await send([video])
  await send([audio])
  await send()
  await assert.rejects(send([audio]), /Invalid/)
  await assert.rejects(send())
  assert.equal(reads, 1)
  assert.equal(requests.length, 7)
  for (const request of requests) {
    assert.deepEqual(request.tools, [{ type: 'video_read', execution: 'client' }])
    assert.deepEqual(request.input.slice(0, 1), requests[0].input)
  }
  assert.deepEqual(requests[4], requests[0])
})

test('audio alone needs exact model and provider and never reads unsupported media', async t => {
  const { provider, requests } = fixture(t, [reply([message])])
  let reads = 0
  const nativeMedia: NativeMedia[] = [{ kind: 'audio', async read() { reads++; return { kind: 'audio', audio_url } } }]
  await assert.rejects(provider.chat([], [], { model: 'gpt-6.2-astra', nativeMedia }), /requires/)
  await assert.rejects(openaiResponses({ ...defaults, providerName: 'other', nativeMedia }), /requires/)
  const result = await provider.chat([], [], { model, nativeMedia })
  assert.equal(reads, 1)
  assert.deepEqual(requests[0].tools, [{ type: 'video_read', execution: 'client' }])
  assert.doesNotMatch(JSON.stringify(requests[0].input), /input_video_reference/)
  assert.equal(result.content, 'done')
})

test('unbound ids, duplicate calls and out-of-range requests never reach decoder; unavailable reads stay private', async t => {
  const { requests } = fixture(t, [reply([{ ...read, video_id: '../secret' }]), reply([read, read]),
    reply([{ ...read, start_seconds: -1 }, { ...read, call_id: 'b', frames: { fps: 1e8 } }, { ...read, call_id: 'c' }]), reply([message])])
  let reads = 0
  const nativeMedia: NativeMedia[] = [{ kind: 'video', async read() { reads++; throw new Error('/private/path') } }]
  for (let i = 0; i < 2; i++) await assert.rejects(openaiResponses({ ...defaults, nativeMedia }), /Invalid/)
  const result = await openaiResponses({ ...defaults, nativeMedia })
  assert.equal(result.content, 'done')
  assert.equal(reads, 1)
  for (const output of requests.at(-1)!.input.slice(-3)) assert.match(output.output, /unavailable/)
  assert.doesNotMatch(JSON.stringify(requests), /private/)
})

test('abort and inference budget prevent the next request', async t => {
  const { requests } = fixture(t, [reply([read]), reply([metadata])])
  const controller = new AbortController()
  const video: NativeMedia = { kind: 'video', async read(_, signal) {
    if (signal === controller.signal) controller.abort()
    return { kind: 'metadata', ...meta }
  } }
  const params = { ...defaults, nativeMedia: [video] }
  await assert.rejects(openaiResponses({ ...params, signal: controller.signal }), { name: 'AbortError' })
  await assert.rejects(openaiResponses({ ...params, onNativeMediaRound() { throw new Error('budget') } }), /budget/)
  assert.equal(requests.length, 2)
})

test('limits bound the entire stateless exchange', async t => {
  const { requests } = fixture(t, Array.from({ length: 9 }, (_, i) => reply([{ ...metadata, call_id: `call_${i}` }])))
  const video: NativeMedia = { kind: 'video', async read() { return { kind: 'metadata', ...meta } } }
  await assert.rejects(openaiResponses({ ...defaults, nativeMedia: [video] }), /oversized/)
  assert.equal(requests.length, 9)
})

test('audio cannot send non-inline URLs, oversized data, or private decoder errors', async t => {
  const { requests } = fixture(t, [])
  for (const audio_url of ['https://private.invalid/', `data:audio/wav;base64,${'A'.repeat(32 * 1024 * 1024)}`]) {
    await assert.rejects(openaiResponses({ ...defaults, nativeMedia: [{ kind: 'audio', async read() { return { kind: 'audio', audio_url } } }] }), /Invalid/)
  }
  await assert.rejects(openaiResponses({ ...defaults, nativeMedia: [{ kind: 'audio', async read() { throw new Error('private') } }] }),
    { message: 'Could not read native media' })
  assert.equal(requests.length, 0)
})

test('a late 401 never restarts already billed video rounds', async t => {
  const { requests, provider } = fixture(t, [reply([metadata]), new Response('', { status: 401 })])
  const video: NativeMedia = { kind: 'video', async read() { return { kind: 'metadata', ...meta } } }
  await assert.rejects(provider.chat([], [], { model, nativeMedia: [video] }), { status: 401 })
  assert.equal(requests.length, 2)
})
