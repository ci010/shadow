import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { initializeNodeTelemetry } from '../otel/runtime.ts'
import { OtelStore } from '../otel/store.ts'
import { activeSpan } from '../otel/tracing.ts'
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
  let decodes = 0
  const video: NativeMedia = { kind: 'video', async read(_, signal) {
    decodes++
    if (signal === controller.signal) controller.abort()
    return { kind: 'metadata', ...meta }
  } }
  const params = { ...defaults, nativeMedia: [video] }
  await assert.rejects(openaiResponses({ ...params, signal: controller.signal }), { name: 'AbortError' })
  await assert.rejects(openaiResponses({ ...params, onNativeMediaRound() { throw new Error('budget') } }), /budget/)
  assert.equal(requests.length, 2)
  assert.equal(decodes, 1, 'no second decode without continuation budget')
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

// Exercise the same OTel projection the live and persisted Diagnosis trace uses.
test('native diagnostics separate declaration, requested operations, execution and delivery without media or private IDs', async t => {
  const store = new OtelStore(':memory:')
  const telemetry = initializeNodeTelemetry(store)
  t.after(async () => { await telemetry.shutdown(); store.close() })
  const sessionId = 'test:video-trace'
  const events = () => {
    const spans = store.querySessionSpans({ sessionId }).entries.filter(span => span.name === 'agent.chat')
    return (spans.find(span => span.live) ?? spans[0]).events.filter(e => /^(provider\.round|native_tool)\./.test(e.name))
  }
  const { provider } = fixture(t, [reply([message]), reply([reasoning, { ...metadata, video_id: 'video_2' }]), reply([{ ...read, video_id: 'video_2', call_id: 'opaque-id' }]),
    reply([message]), reply([read]), new Response('private-body', { status: 400 }),
    reply([{ ...read, video_id: 'private-path' }]), reply([read]), reply([metadata]),
    reply([read]), new Response('private', { status: 503, headers: { 'retry-after': '0' } }), reply([message])])
  const video: NativeMedia = { kind: 'video', device: 'child', async read(spec) {
    assert.equal(events().at(-1)?.name, 'native_tool.start')
    return spec.kind === 'metadata' ? { kind: 'metadata', ...meta } : { kind: 'read',
      frames: [{ timestamp_seconds: 0, image_url: 'data:image/jpeg;base64,YWJj' }], audio: { start_seconds: 0, audio_url } }
  } }
  const chat = <T>(fn: () => Promise<T>) => activeSpan('agent.chat', fn, { attributes: { sessionId } })
  await chat(() => provider.chat([], [], { model }))
  assert.deepEqual(events().map(e => e.name), ['provider.round.start', 'provider.round.end'])
  assert.equal(events()[0].attributes.videos, '')
  assert.equal(events()[0].attributes.tool, 'video_read')
  assert.equal(events()[1].attributes.readRequests, '0')
  await chat(() => provider.chat([], [], { model, nativeMedia: [audio, video] }))
  const log = events()
  assert.deepEqual(log.map(e => e.name), ['provider.round.start', 'provider.round.end', 'native_tool.start', 'native_tool.end',
    'provider.round.start', 'provider.round.end', 'native_tool.start', 'native_tool.end', 'provider.round.start', 'provider.round.end'])
  assert.equal(log[0].attributes.videos, 'video_2')
  assert.equal(log[1].attributes.metadataRequests, '1')
  assert.equal(log[3].attributes.hasAudio, 'true')
  assert.equal(log[4].attributes.outputs, '1')
  assert.equal(log[5].attributes.readRequests, '1')
  assert.deepEqual(log[6].attributes, { round: '2', call: '2', tool: 'video_read', videoId: 'video_2', device: 'child',
    startSeconds: '0', endSeconds: '1', modalities: 'frames,audio', fps: '1',
    'crop.x': '2', 'crop.y': '4', 'crop.width': '110', 'crop.height': '86', 'size.width': '64', 'size.height': '48' })
  assert.equal(log[7].attributes.frames, '1')
  assert.equal(log[7].attributes.audio, 'true')
  assert.equal(log[8].attributes.outputs, '1')
  assert.equal(log[9].attributes.status, 'completed')
  assert.equal(log[9].attributes.inputTokens, '10')
  assert.doesNotMatch(JSON.stringify(log), /opaque|data:|YWJj|synthetic/)

  const broken: NativeMedia = { kind: 'video', async read() { throw new Error('private-decoder') } }
  await assert.rejects(chat(() => openaiResponses({ ...defaults, nativeMedia: [broken] })), { status: 400 })
  assert.equal(events()[3].attributes.reason, 'decode')
  assert.equal(events()[3].attributes.status, 'failed')
  assert.equal(events()[4].attributes.outputs, '1') // recoverable unavailable result
  assert.equal(events()[5].attributes.httpStatus, '400')
  assert.equal(events()[5].attributes.status, 'failed')
  assert.doesNotMatch(JSON.stringify(events()), /private/)
  await assert.rejects(chat(() => openaiResponses({ ...defaults, nativeMedia: [video] })), /Invalid/)
  assert.equal(events()[3].attributes.reason, 'binding')
  assert.doesNotMatch(JSON.stringify(events()), /private/)
  const controller = new AbortController()
  const abort: NativeMedia = { kind: 'video', async read() { controller.abort(); throw new Error('private') } }
  await assert.rejects(chat(() => openaiResponses({ ...defaults, nativeMedia: [abort], signal: controller.signal })), { name: 'AbortError' })
  assert.equal(events().at(-1)?.attributes.status, 'aborted')
  await assert.rejects(chat(() => openaiResponses({ ...defaults, nativeMedia: [video], onNativeMediaRound() { throw new Error('budget') } })), /budget/)
  assert.deepEqual(events().map(e => e.name), ['provider.round.start', 'provider.round.end']) // no unreturnable decode
  assert.equal(events()[1].attributes.metadataRequests, '1')

  const clipped: NativeMedia = { kind: 'video', device: 'main', async read() {
    const audio_url = 'data:audio/wav;base64,' + Buffer.alloc(44 + 16000).toString('base64')
    return { kind: 'read', audio: { start_seconds: 0, audio_url } }
  } }
  await chat(() => openaiResponses({ ...defaults, nativeMedia: [clipped] }))
  assert.equal(events()[3].attributes.audioSeconds, '0.5')
  assert.deepEqual(events().slice(4).map(({ attributes: a }) => [a.round, a.attempt, a.status ?? a.outputs]), [
    ['2', '1', '1'], ['2', '1', 'failed'], ['2', '2', '1'], ['2', '2', 'completed'],
  ])
})

test('mixed video responses yield only bound native operations and never preview a deferred ordinary function', async t => {
  const { withStreamObserver } = await import('./streaming.ts')
  const deferred = { ...fn, name: 'write' }
  const added = { type: 'response.output_item.added', output_index: 0, item: deferred }
  const end = { type: 'response.completed', response: { status: 'completed', output: [deferred, metadata] } }
  const { requests } = fixture(t, [new Response([added, end].map(item => `data: ${JSON.stringify(item)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } }), reply([message])])
  const events: string[] = []
  const result = await withStreamObserver(d => events.push(d.type), () => openaiResponses({ ...defaults,
    nativeMedia: [{ kind: 'video', async read() { events.push('decode'); return { kind: 'metadata', ...meta } } }],
    async dispatchNativeTool(operation) {
      assert.equal(requests.length, 1)
      events.push(operation.call.name)
      const { summary } = await operation.execute()
      assert.equal(summary.width, 128)
      await assert.rejects(operation.execute(), /Invalid/)
    },
  }))
  assert.equal(result.content, 'done')
  assert.deepEqual(events, ['video.metadata', 'decode'])
  assert.match(requests[1].input.at(-2).output, /^Not executed/)
  assert.equal(requests[1].input.at(-1).type, 'video_metadata_call_output')
})

test('a dispatcher cannot accidentally send an empty output slot', async t => {
  const { requests } = fixture(t, [reply([metadata])])
  await assert.rejects(openaiResponses({ ...defaults, dispatchNativeTool: async () => {},
    nativeMedia: [{ kind: 'video', async read() { throw new Error('unexpected decode') } }],
  }), /incomplete continuation/)
  assert.equal(requests.length, 1)
})

const ref: ChatMessage = { role: 'user', content: 'clip', video_refs: ['video_1'] }
const observation = (items: unknown[], video_output: unknown, callId = 'meta', index = 0): ChatMessage => ({
  role: 'assistant', content: `summary ${index}`, video_round: { items, index, callId }, video_output,
})

test('JSON history alone rebuilds exact mixed round, including reasoning, deferred output and timed media', async t => {
  const batch = [reasoning, metadata, fn, read]
  const { provider, requests } = fixture(t, [reply(batch), reply([message]), reply([message])])
  const messages: ChatMessage[] = [
    { role: 'assistant', content: null, tool_calls: ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } })) },
    { role: 'tool', tool_call_id: 'a', content: 'clip', video_refs: ['video_1'] },
    { role: 'tool', tool_call_id: 'b', content: 'notes' },
  ]
  const summaries: ChatMessage[] = []
  const result = await provider.chat(messages, [], { model,
    nativeMedia: [{ kind: 'video', videoId: 'video_1', async read(request) {
      return request.kind === 'metadata' ? { kind: 'metadata', ...meta } : { kind: 'read',
        frames: [{ timestamp_seconds: 0, image_url: 'data:image/jpeg;base64,YWJj' }], audio: { start_seconds: 0, audio_url } }
    } }],
    async dispatchNativeTool(operation) {
      assert.deepEqual(operation.round, { index: summaries.length, items: summaries.length ? [] : batch, callId: summaries.length ? 'read' : 'meta' })
      summaries.push({ role: 'assistant', content: 'summary', video_round: operation.round, video_output: (await operation.execute()).output })
    },
  })
  assert.doesNotMatch(JSON.stringify(result.providerState ?? {}), /opaque|video_|base64/)
  await provider.chat(JSON.parse(JSON.stringify([...messages, ...summaries])), [], { model })
  assert.deepEqual(requests[0].input.map(i => i.type), ['function_call', 'function_call', 'function_call_output', 'function_call_output', 'message'])
  assert.deepEqual(requests[2].input, requests[1].input)
})

test('malformed, ambiguous, oversized, partial and off-route histories retain summaries only', async t => {
  const valid = observation([reasoning, metadata], meta)
  const histories = [
    [ref, observation([reasoning, metadata, read], meta)],
    [ref, observation([metadata, read], meta), observation([], { audio: { audio_url: 'file:///secret', start_seconds: 0 } }, 'read', 1)],
    [ref, observation([metadata, { ...metadata, call_id: 'next' }], meta), observation([], meta, 'other', 1)],
    [ref, observation([metadata, metadata], meta), observation([], meta, 'meta', 1)],
    [ref, observation([metadata, { type: 'unknown' }], meta)],
    [ref, observation([metadata], 'data:audio/wav;base64,YWJj')],
    [ref, observation([read], { audio: { start_seconds: 0, audio_url: `data:audio/wav;base64,${'A'.repeat(32 * 1024 * 1024)}` } }, 'read')],
    [ref, observation([{ ...metadata, video_id: 'video_2' }], meta)],
    [ref, ref, valid], [valid, ref], [valid],
  ]
  const { requests } = fixture(t, Array.from({ length: histories.length + 2 }, () => reply([message])))
  for (const messages of histories) await openaiResponses({ ...defaults, messages })
  await openaiResponses({ ...defaults, messages: [ref, valid], providerName: 'other' })
  await openaiResponses({ ...defaults, messages: [ref, valid], model: 'gpt-6.2-astra' })
  for (const request of requests) {
    const input = JSON.stringify(request.input)
    assert.match(input, /summary 0/)
    assert.doesNotMatch(input, /opaque|video_(read|metadata)_call|base64|secret/)
  }
  for (const request of requests.slice(-2)) assert.doesNotMatch(JSON.stringify(request.input), /input_video_reference/)
})

test('many historical references bind only by ID; offline metadata yields a private replayable error', async t => {
  const calls = [metadata, { ...metadata, call_id: 'last', video_id: 'video_9' }]
  const { requests } = fixture(t, [reply(calls), reply([message]), reply([message]), reply([metadata])])
  const messages: ChatMessage[] = Array.from({ length: 9 }, (_, i) => ({ ...ref, video_refs: [`video_${i + 1}`] }))
  const reads: string[] = []
  const nativeMedia: NativeMedia[] = messages.map(({ video_refs }) => ({ kind: 'video', videoId: video_refs![0],
    async read() {
      reads.push(this.videoId!)
      if (this.videoId === 'video_1') throw new Error('private path')
      return { kind: 'metadata' as const, ...meta }
    },
  }))
  await openaiResponses({ ...defaults, messages, nativeMedia: nativeMedia.reverse() })
  assert.deepEqual(reads, ['video_1', 'video_9'])
  const error = requests[1].input.at(-2).output
  assert.match(error, /unavailable/)
  assert.doesNotMatch(error, /private/)
  await openaiResponses({ ...defaults, messages: [...messages, observation(calls, error), observation([], meta, 'last', 1)] })
  assert.deepEqual(requests[2].input, requests[1].input)
  await assert.rejects(openaiResponses({ ...defaults, messages }), /Invalid/)
  assert.equal(requests.length, 4) // historical references cannot authorize a headless continuation
  await assert.rejects(openaiResponses({ ...defaults, nativeMedia: Array(9).fill(audio) }), /oversized/)
})

test('fresh audio has priority; history replays >12 MiB observations and falls back only by whole round', async () => {
  const { ResponsesMedia } = await import('./responses-media.ts')
  const { NativeToolTrace } = await import('./native-tool-trace.ts')
  const image_url = `data:image/jpeg;base64,${'A'.repeat(13 * 1024 * 1024)}`
  const large = { frames: [{ timestamp_seconds: 0, image_url }] }
  const fresh = `data:audio/wav;base64,${'A'.repeat(7 * 1024 * 1024)}`
  const history = [ref, observation([metadata, read], meta), observation([], large, 'read', 1),
    observation([{ ...read, call_id: 'recent' }], large, 'recent'),
    observation([{ ...read, call_id: 'incomplete' }, { ...metadata, call_id: 'bad' }], large, 'incomplete'),
    observation([], {}, 'bad', 1)]
  const prepare = (media: NativeMedia[]) => new ResponsesMedia(new NativeToolTrace()).prepare(history, () => assert.fail(), media)
  assert.deepEqual([...(await prepare([])).groups.keys()].sort(), [1, 3])
  const projected = await prepare([{ kind: 'audio', async read() { return { kind: 'audio', audio_url: fresh } } }])
  assert.deepEqual([...projected.groups.keys()], [3])
  assert.equal(projected.content.at(-1)?.audio_url, fresh)
})

test('near-full history leaves one decoder reply for a new sample and preserves its pinned source revision', async () => {
  const { prepareNativeMedia, mediaLimits } = await import('./native-media.ts')
  const { ResponsesMedia } = await import('./responses-media.ts')
  const { NativeToolTrace } = await import('./native-tool-trace.ts')
  const image_url = `data:image/jpeg;base64,${'A'.repeat(mediaLimits.replyBytes - 4096)}`
  const frames = [{ timestamp_seconds: 0, image_url }]
  const history = [ref, ...['old', 'recent'].map(call_id => observation([{ ...read, call_id }], { frames }, call_id))]
  const video = await prepareNativeMedia('video', async request => {
    if (request.kind === 'metadata') return { kind: 'metadata', revision: 'pinned', ...meta }
    assert.equal(request.kind, 'read')
    assert.equal(request.revision, 'pinned')
    return { kind: 'read', frames }
  }, new AbortController().signal)
  assert.equal(video.revision, 'pinned')
  video.videoId = 'video_1'
  const media = new ResponsesMedia(new NativeToolTrace())
  const replay = await media.prepare(history, () => assert.fail(), [video])
  assert.deepEqual([...replay.groups.keys()], [2])
  const operations = media.operations([], [read], () => assert.fail())!
  const result = await operations[0].execute()
  assert.deepEqual(result.output, { frames })
})
