import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { CopilotAuthenticatorV2, CopilotProviderV2 } from './copilot-v2.ts'
import { copilotImageModels, copilotModelEndpoint } from './copilot.ts'
import { AggregatedProvider } from './aggregated.ts'
import { ProviderHttpError, type ChatMessage, type ModelInfo } from './provider.ts'
import { providerPlugin } from './routes.ts'
import { REASONING_EFFORTS } from '../agent/llm-config.ts'
import { ConfigSchema } from '../config/schema.ts'
import { runtimeContextEvent } from '../sessions/runtime-context-event.ts'
import { modelCapabilityInstructions, supportsNativeMedia } from '../sessions/native-media.ts'
import { ReadTool } from '../tools/read.ts'
import { Tools } from '../tools/registry.ts'

const astra = {
  id: 'gpt-6-astra',
  supported_endpoints: ['/responses', 'ws:/responses'],
  capabilities: {
    type: 'chat',
    supports: { vision: true, tool_calls: true, reasoning_effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
    limits: { max_context_window_tokens: 1_000_000 },
  },
}
const dual = { id: 'gpt-5-mini', supported_endpoints: ['/chat/completions', '/responses', 'ws:/responses'] }
const responsesReply = {
  id: 'resp_synthetic',
  model: astra.id,
  status: 'completed',
  output: [{ type: 'message', id: 'msg_synthetic', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hello', annotations: [] }] }],
  usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
}
const chatReply = { model: dual.id, choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }] }

function fixture(t: TestContext, metadata: unknown = { data: [astra, dual] }, cache?: ModelInfo[]) {
  const files = new Map<string, string>([
    ['api-key.json', JSON.stringify({ token: 'synthetic-test-key', expires_at: Date.now() / 1000 + 3600, directOAuth: { clientId: 'Ov23ctr1Udn5GokVCVJf', scope: 'copilot', expiryKnown: true } })],
  ])
  if (cache) files.set('models.json', JSON.stringify({ models: cache, fetchedAt: Date.now() }))
  const auth = new CopilotAuthenticatorV2(join(process.cwd(), '.test-data', 'virtual-protocol-auth'), {
    storage: {
      read: (path) => files.get(basename(path)),
      write: (path, value) => { files.set(basename(path), value) },
      remove: (path) => { files.delete(basename(path)) },
    },
    fetch: async () => { throw new Error('Unexpected OAuth exchange') },
  })
  const posts: Array<{ path: string; body: Record<string, unknown>; encoding: string | null }> = []
  let modelReads = 0
  let modelResponse = metadata
  let postResponse: Response | undefined
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted()
    const path = new URL(String(url)).pathname
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('copilot-integration-id'), 'copilot-developer-app')
    assert.equal(headers.get('user-agent'), 'Shadow')
    assert.equal(headers.has('editor-version'), false)
    assert.equal(headers.has('editor-plugin-version'), false)
    assert.equal(headers.has('openai-intent'), false)
    assert.doesNotMatch(JSON.stringify([...headers]), /vscode|copilot-chat|GitHubCopilotChat|conversation-panel/i)
    if (path === '/models') {
      modelReads++
      return modelResponse instanceof Response ? modelResponse.clone() : Response.json(modelResponse)
    }

    assert.equal(init?.method, 'POST')
    const encoding = new Headers(init.headers).get('content-encoding')
    const json = encoding === 'gzip' ? gunzipSync(init.body as Buffer).toString('utf8') : String(init.body)
    posts.push({ path, body: JSON.parse(json), encoding })
    if (postResponse) return postResponse.clone()
    if (path === '/responses') return Response.json(responsesReply)
    assert.equal(path, '/chat/completions')
    return Response.json(chatReply)
  })
  return {
    auth, files, posts,
    provider: new CopilotProviderV2(auth),
    reads: () => modelReads,
    metadata: (value: unknown) => { modelResponse = value },
    reply: (value: Response) => { postResponse = value },
  }
}

const image = {
  id: 'synthetic-image', model_picker_enabled: false,
  capabilities: { type: 'image', limits: { max_prompt_tokens: 32000 } },
  supported_endpoints: ['/v1/images/generations', '/v1/images/edits'],
}

test('Copilot image metadata is separate from chat, scoped to the sign-in and refreshed with /models', async t => {
  const f = fixture(t, { data: [dual, image, image] })
  assert.equal(copilotImageModels(f.auth), undefined)
  assert.deepEqual(await f.provider.listModels(), [dual.id])
  assert.deepEqual(f.auth.readModelsCache()?.models.map(m => m.id), [dual.id])
  const expected = [{ id: image.id, generate: true, edit: true, maxPromptTokens: 32000 }]
  assert.deepEqual(copilotImageModels(f.auth), expected)
  f.metadata({ data: [dual] })
  await f.provider.listModels()
  assert.equal(f.reads(), 1)
  assert.deepEqual(copilotImageModels(f.auth), expected)
  await new CopilotProviderV2(f.auth).listModels()
  assert.deepEqual(copilotImageModels(f.auth), [])
  const other = fixture(t, { data: [image] })
  assert.equal(copilotImageModels(other.auth), undefined)
  assert.deepEqual(await other.provider.listModels(), [])
  assert.deepEqual(copilotImageModels(other.auth), expected)
  assert.deepEqual(copilotImageModels(f.auth), [])
  other.auth.signOut()
  assert.equal(copilotImageModels(other.auth), undefined)
})

test('Copilot chat-only disk fallback cannot establish image support or overwrite a live snapshot', async t => {
  const offline = new Response(null, { status: 503 })
  const f = fixture(t, offline, [{ id: dual.id }])
  assert.deepEqual(await f.provider.listModels(), [dual.id])
  assert.equal(copilotImageModels(f.auth), undefined)
  f.metadata({ data: [
    { ...image, supported_endpoints: ['/images/edits'] },
    { id: 'generate', capabilities: { type: 'image', limits: { max_prompt_tokens: -1 } }, supported_endpoints: ['/v1/images/generations'] },
  ] })
  assert.deepEqual(await f.provider.listModels(), [dual.id])
  const expected = [
    { id: image.id, generate: false, edit: true, maxPromptTokens: 32000 },
    { id: 'generate', generate: true, edit: false },
  ]
  assert.deepEqual(copilotImageModels(f.auth), expected)
  f.metadata(offline)
  await f.provider.listModels()
  assert.deepEqual(copilotImageModels(f.auth), expected)
})

for (const model of [astra.id, dual.id]) test(`${model}: persisted runtime events preserve the complete prior wire prefix and cache reports`, async t => {
  const f = fixture(t)
  const history: ChatMessage[] = [
    { role: 'system', content: 'Stable policy. Current runtime contracts remain authoritative.' },
    { role: 'user', content: 'Synthetic task 检查🔎\n'.repeat(1500) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'first', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'first', content: 'First result' },
  ]
  const original = structuredClone(history)
  for (let iteration = 0; iteration < 2; iteration++) {
    const usage = model === astra.id
      ? { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: iteration ? 80 : 0 } }
      : { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: iteration ? 80 : 0 } }
    f.reply(Response.json(model === astra.id ? { ...responsesReply, usage } : { ...chatReply, usage }))
    history.push((await runtimeContextEvent(history, 'work', `Current contract revision ${iteration}`, '.'))!)
    const messages = history
    assert.deepEqual(messages.filter(message => message.role === 'system'), [original[0]])
    const result = await f.provider.chat(messages, [], { model })
    assert.equal(result.usage?.cachedTokens, iteration ? 80 : 0)
    if (!iteration) history.push(
      { role: 'assistant', content: null, tool_calls: [{ id: 'second', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'second', content: 'Second result' },
    )
  }
  assert(f.posts.every(post => post.encoding === (model === astra.id ? 'gzip' : null)))
  assert(f.posts.every(post => !('prompt_cache_key' in post.body)))
  const field = model === astra.id ? 'input' : 'messages'
  const first = f.posts[0].body[field] as unknown[]
  const second = f.posts[1].body[field] as unknown[]
  assert.deepEqual(second.slice(0, first.length), first)
  assert.match(JSON.stringify(first), /revision 0/)
  assert.match(JSON.stringify(second), /revision 0/)
  assert.match(JSON.stringify(second), /revision 1/)
  assert.doesNotMatch(JSON.stringify(second), /Remaining execution budget|inference requests including this one/)
  assert.deepEqual(history.slice(0, original.length), original)
  assert.match(JSON.stringify(history), /runtime-context-work/)
  assert.doesNotMatch(JSON.stringify(history), /runtime-context-audience/)
  assert.doesNotMatch(JSON.stringify(history), /Remaining execution budget/)
})

test('Copilot Responses: native media switches append capability events without changing read or prior input', async t => {
  const media = { ...astra, id: 'gpt-6.3-astra' }
  const f = fixture(t, { data: [media, astra] })
  const tools = new Tools('.')
  const read = new ReadTool('.')
  tools.register(read)
  const guidance = /GPT-6\.3|native listening|audio\/video|video_read|v:uploads\/|media lasts one inference/i
  const history: ChatMessage[] = [
    { role: 'system', content: 'Stable policy.' },
    { role: 'user', content: 'Inspect the file.' },
  ]
  let previous: unknown[] = history.map(({ role, content }) => ({
    type: 'message', role, content: [{ type: 'input_text', text: content }],
  }))
  for (const [model, expected] of [
    [media.id, 'enabled'], [media.id, 'unchanged'], [astra.id, 'cleared'], [media.id, 'enabled'],
  ] as const) {
    const text = modelCapabilityInstructions(supportsNativeMedia(f.provider, model), true, true)
    const event = await runtimeContextEvent(history, 'model-capabilities', text, '.')
    if (event) history.push(event)
    f.reply(Response.json({ ...responsesReply, model }))
    await f.provider.chat(history, tools.getDefinitions(), { model })
    const { path, body } = f.posts.at(-1)!
    assert.equal(path, '/responses')
    assert.equal(body.model, model)
    const [wireRead, ...native] = body.tools as { name: string; description: string }[]
    assert.deepEqual(wireRead, (f.posts[0].body.tools as unknown[])[0])
    assert.deepEqual(native, model === media.id ? [{ type: 'video_read', execution: 'client' }] : [])
    assert.equal(wireRead.name, 'read')
    assert.equal(wireRead.description, read.description)
    const input = body.input as unknown[]
    assert.deepEqual(input.slice(0, previous.length), previous)
    const added = input.slice(previous.length)
    assert.equal(added.length, expected === 'unchanged' ? 0 : 1)
    if (expected !== 'unchanged') {
      assert.match(JSON.stringify(added), /runtime-context-model-capabilities/)
      assert.match(JSON.stringify(added), expected === 'enabled' ? /Native audio\/video understanding/ : /Snapshot cleared/)
    }
    previous = input
  }
  assert.equal(f.posts.length, 4)
  assert.doesNotMatch(JSON.stringify((f.posts[0].body.tools as unknown[])[0]), guidance)
  assert.doesNotMatch(read.description, guidance)
})

test('default model and provider fallback both send Astra with configured medium effort', async t => {
  const f = fixture(t)
  const config = ConfigSchema.parse({})
  const provider = new AggregatedProvider(new Map([['copilot', f.provider]]), 'copilot')
  await provider.chat([{ role: 'user', content: 'hi' }], [], config.agent)
  await f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: '', reasoningEffort: config.agent.reasoningEffort })
  assert.equal(f.posts.length, 2)
  for (const post of f.posts) {
    assert.equal(post.path, '/responses')
    assert.equal(post.body.model, 'gpt-6-astra')
    assert.deepEqual(post.body.reasoning, { effort: 'medium' })
  }
})

test('Astra capability metadata routes qualified model to Responses without substituting the model', async (t) => {
  const f = fixture(t)
  const provider = new AggregatedProvider(new Map([['copilot', f.provider]]), 'copilot')
  const result = await provider.chat([{ role: 'user', content: 'hi' }], [], { model: 'gpt-6-astra@copilot' })
  assert.equal(result.content, 'Hello')
  assert.equal(f.posts.length, 1)
  assert.equal(f.posts[0].path, '/responses')
  assert.equal(f.posts[0].body.model, astra.id)
  assert.equal(f.posts[0].body.messages, undefined)
  assert.ok(Array.isArray(f.posts[0].body.input))
  const infos = await provider.listModelInfos()
  assert.deepEqual(infos.find((info) => info.id === 'gpt-6-astra@copilot')?.supportedEndpoints, astra.supported_endpoints)
  assert.equal(f.reads(), 1)
})

test('dual-endpoint and legacy models retain chat-completions and strip Responses continuation data', async (t) => {
  const f = fixture(t, { data: [dual, { id: 'legacy-chat' }] })
  const history = [{
    role: 'assistant' as const, content: 'Earlier answer',
    video_round: { items: ['opaque-call'], index: 0, callId: 'history' },
    video_output: 'data:audio/wav;base64,YWJj',
    video_sources: [{ id: 'video_1', path: '/private-path', device: 'main' as const }], video_refs: ['video_1'],
    reasoning_text: 'Display-only narration',
    responseContext: { version: 1 as const, turnId: 'private-turn', responseId: 'private-response',
      source: { kind: 'event' as const, eventId: 'event', type: 'fixture', source: 'worker' }, userInvolved: false },
    provider_state: {
      provider: 'copilot' as const, model: astra.id,
      reasoning: [{ type: 'reasoning' as const, encrypted_content: 'synthetic-opaque-state', summary: [] }],
    },
  }, { role: 'user' as const, content: 'hi' }]
  for (const model of [dual.id, 'legacy-chat']) {
    await f.provider.chat(history, [], { model })
    const request = f.posts.at(-1)!
    assert.equal(request.path, '/chat/completions')
    assert.equal(request.body.model, model)
    assert.doesNotMatch(JSON.stringify(request.body), /provider_state|synthetic-opaque-state|Display-only narration|responseContext|private-turn|video_|opaque-call|base64|private-path/)
  }
})

test('new model capabilities survive cache restoration and an offline model lookup', async (t) => {
  const f = fixture(t)
  await f.provider.listModels()
  const cached = JSON.parse(f.files.get('models.json')!)
  assert.deepEqual(cached.models.find((model: ModelInfo) => model.id === astra.id).supportedEndpoints, astra.supported_endpoints)
  f.metadata(new Response('offline', { status: 503 }))
  await new CopilotProviderV2(f.auth).chat([{ role: 'user', content: 'hi' }], [], { model: astra.id })
  assert.equal(f.posts[0].path, '/responses')
})

test('old cache gains endpoint capabilities from the next successful metadata request', async (t) => {
  const f = fixture(t, { data: [astra] }, [{ id: astra.id }])
  await f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: astra.id })
  assert.equal(f.posts[0].path, '/responses')
})

test('models hidden from the picker retain endpoint routing for saved sessions and offline caches', async (t) => {
  const f = fixture(t, { data: [{ ...astra, model_picker_enabled: false }, dual] })
  assert.deepEqual(await f.provider.listModels(), [dual.id])
  assert.deepEqual((await f.provider.listModelInfos()).map((model) => model.id), [dual.id])
  await f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: astra.id })
  assert.equal(f.posts[0].path, '/responses')
  f.metadata(new Response('offline', { status: 503 }))
  await new CopilotProviderV2(f.auth).chat([{ role: 'user', content: 'hi' }], [], { model: astra.id })
  assert.equal(f.posts[1].path, '/responses')
})

test('unknown capability data uses explicit legacy compatibility, but explicit unsupported endpoints fail before POST', async (t) => {
  const f = fixture(t, { data: [{ id: 'ws-only', supported_endpoints: ['ws:/responses'] }] })
  assert.equal(copilotModelEndpoint(undefined), '/chat/completions')
  assert.equal(copilotModelEndpoint({ id: 'old-cache' }), '/chat/completions')
  assert.throws(() => copilotModelEndpoint({ id: 'empty', supportedEndpoints: [] }), /does not advertise/)
  await assert.rejects(f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: 'ws-only' }), /does not advertise/)
  assert.equal(f.posts.length, 0)
  await f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: 'new-unknown-model' })
  assert.equal(f.posts[0].path, '/chat/completions')
  assert.equal(f.posts[0].body.model, 'new-unknown-model')
})

test('unsupported_api_for_model HTTP 400 is not retried against another endpoint or treated as a 401', async (t) => {
  const f = fixture(t)
  f.reply(Response.json({ error: { code: 'unsupported_api_for_model', message: 'Unsupported endpoint, reference 401' } }, { status: 400 }))
  await assert.rejects(f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: dual.id }), (error) =>
    error instanceof ProviderHttpError && error.status === 400 && error.code === 'unsupported_api_for_model')
  assert.equal(f.posts.length, 1)
  assert.equal(f.auth.hasValidApiKey(), true)
})

for (const model of [astra.id, dual.id]) {
  for (const code of ['model_not_supported', 'unsupported_api_for_model']) {
    test(`${model}: ${code} names the rejected model, refreshes metadata next time and never substitutes or retries`, async t => {
      const f = fixture(t)
      f.reply(Response.json({ error: { code, message: 'private upstream body with unrelated reference 401' } }, { status: 400 }))
      await assert.rejects(f.provider.chat([{ role: 'user', content: 'hi' }], [], { model }), error => {
        assert(error instanceof ProviderHttpError)
        assert.equal(error.status, 400)
        assert.equal(error.code, code)
        assert(error.message.includes(`${model}@copilot`))
        assert(error.message.includes(model === astra.id ? '/responses' : '/chat/completions'))
        assert.match(error.message, /Project settings > Models/)
        assert.match(error.message, /not automatically replayed/)
        assert.doesNotMatch(error.message, /private upstream body|synthetic-test-key/)
        return true
      })
      assert.equal(f.posts.length, 1)
      assert.equal(f.posts[0].body.model, model)
      assert.equal(f.reads(), 1)
      assert(f.auth.hasValidApiKey(), 'model rejection must not discard valid authentication')
      f.metadata({ data: [{ id: 'replacement-from-catalog', supported_endpoints: ['/chat/completions'] }] })
      assert.deepEqual(await f.provider.listModels(), ['replacement-from-catalog'])
      assert.equal(f.reads(), 2, 'the next lookup must not use the metadata rejected by the server')
      assert.equal(f.posts.length, 1)
    })
  }
}

test('gateway exposes model rejection as HTTP 400 with its actionable provider error, not a generic 500', async t => {
  const f = fixture(t)
  const app = new Hono()
  providerPlugin(new AggregatedProvider(new Map([['copilot', f.provider]]), 'copilot'))(app)
  for (const code of ['model_not_supported', 'unsupported_api_for_model']) {
    f.reply(Response.json({ error: { code } }, { status: 400 }))
    const response = await app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: `${astra.id}@copilot`, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error, code)
    assert(body.detail.includes(`${astra.id}@copilot`))
  }
  assert.equal(f.posts.length, 2)
})

test('Responses reasoning effort uses declared support and does not silently lower an unsupported choice', async (t) => {
  const f = fixture(t, { data: [{ ...astra, capabilities: { supports: { reasoning_effort: ['high'] } } }] })
  await assert.rejects(f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: astra.id, reasoningEffort: 'max' }), /does not support reasoning effort/)
  assert.equal(f.posts.length, 0)
  await f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: astra.id, reasoningEffort: 'high' })
  assert.deepEqual(f.posts[0].body.reasoning, { effort: 'high' })
})

for (const endpoint of ['/responses', '/chat/completions']) {
  test(`${endpoint} GPT gateway preserves all effort levels including Medium and XHigh`, async (t) => {
    const f = fixture(t, { data: [{
      ...astra, supported_endpoints: [endpoint],
      capabilities: { supports: { reasoning_effort: ['none', ...REASONING_EFFORTS] } },
    }] })
    const app = new Hono()
    providerPlugin(f.provider)(app)
    for (const reasoning_effort of REASONING_EFFORTS) {
      const response = await app.request('/v1/chat/completions', {
        method: 'POST', body: JSON.stringify({
          model: astra.id, messages: [{ role: 'user', content: 'Fixture' }],
          thinking: { type: 'enabled' }, reasoning_effort,
        }),
      })
      assert.equal(response.status, 200)
      const post = f.posts.at(-1)!
      assert.equal(post.path, endpoint)
      assert.deepEqual(endpoint === '/responses' ? post.body.reasoning : post.body.reasoning_effort,
        endpoint === '/responses' ? { effort: reasoning_effort } : reasoning_effort)
      assert.equal('thinking' in post.body, false)
    }
  })

  test(`${endpoint} rejects explicit None when capabilities exclude it before fetching images or generating`, async (t) => {
    const f = fixture(t, { data: [{
      ...astra, supported_endpoints: [endpoint],
      capabilities: { supports: { reasoning_effort: ['high'] } },
    }] })
    for (const reasoningEffort of [undefined, 'high'] as const) {
      await assert.rejects(f.provider.chat([{
        role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://synthetic.invalid/image.png' } }],
      }], [], { model: astra.id, thinking: { type: 'disabled' }, reasoningEffort }),
      /does not support reasoning effort "none"/)
    }
    assert.equal(f.posts.length, 0)
  })

  for (const efforts of [undefined, ['none']]) {
    test(`${endpoint} sends None with ${efforts ? 'explicit' : 'unknown'} capabilities, overriding inherited high`, async (t) => {
      const f = fixture(t, { data: [{
        ...astra, supported_endpoints: [endpoint],
        capabilities: { supports: efforts ? { reasoning_effort: efforts } : {} },
      }] })
      for (const reasoningEffort of [undefined, 'high'] as const) {
        await f.provider.chat([{ role: 'user', content: 'hi' }], [], {
          model: astra.id, thinking: { type: 'disabled' }, reasoningEffort,
        })
      }
      assert.equal(f.posts.length, 2)
      for (const request of f.posts) {
        assert.equal(request.path, endpoint)
        if (endpoint === '/responses') assert.deepEqual(request.body.reasoning, { effort: 'none' })
        else assert.equal(request.body.reasoning_effort, 'none')
        assert.equal('thinking' in request.body, false)
      }
    })
  }
}

test('abort stops metadata lookup instead of sending a legacy or Responses POST', async (t) => {
  const f = fixture(t)
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    controller.abort(new Error('synthetic cancellation'))
    init?.signal?.throwIfAborted()
    assert.fail('Expected aborted fetch')
  })
  await assert.rejects(f.provider.chat([{ role: 'user', content: 'hi' }], [], { model: astra.id, signal: controller.signal }), /synthetic cancellation/)
  assert.equal(f.posts.length, 0)
})

test('the compatible gateway carries provider-only continuity through a tool round without changing its message contract', async () => {
  const state = {
    provider: 'copilot' as const, model: astra.id,
    reasoning: [{ type: 'reasoning' as const, encrypted_content: 'synthetic-encrypted-continuation', summary: [] }],
  }
  let calls = 0
  const app = new Hono()
  providerPlugin({
    name: 'copilot',
    listModels: () => [astra.id],
    chat: async (messages, _tools, options) => {
      assert.ok(options.signal instanceof AbortSignal)
      calls++
      if (calls === 2) {
        assert.deepEqual(messages[1].provider_state, state)
        assert.equal(messages[2].tool_call_id, 'call_fixture')
        return { content: 'done', toolCalls: [] }
      }
      return {
        content: null, providerState: state,
        toolCalls: [{ id: 'call_fixture', name: 'fixture_tool', arguments: {} }],
      }
    },
  })(app)
  const user = { role: 'user', content: 'hi' }
  const first = await app.request('/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: astra.id, messages: [user] }),
  })
  const payload = await first.json()
  assert.equal(first.status, 200)
  assert.equal(payload.choices[0].finish_reason, 'tool_calls')
  const assistant = payload.choices[0].message
  assert.deepEqual(assistant.provider_state, state)
  const second = await app.request('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: astra.id,
      messages: [user, assistant, { role: 'tool', tool_call_id: 'call_fixture', content: 'result' }],
    }),
  })
  assert.equal(second.status, 200)
  assert.equal((await second.json()).choices[0].message.content, 'done')
})

test('GPT-6.1 Sol low effort produces AI credits through the Responses and aggregated-provider path', async t => {
  const model = { ...astra, id: 'gpt-6.1-sol' }
  const f = fixture(t, { data: [model] })
  const provider = new AggregatedProvider(new Map([['copilot', f.provider]]), 'copilot')
  f.reply(Response.json({ ...responsesReply, model: model.id,
    usage: { input_tokens: 26_674, output_tokens: 359, total_tokens: 27_033,
      input_tokens_details: { cached_tokens: 24_000 } } }))
  const result = await provider.chat([{ role: 'user', content: 'Synthetic pricing regression' }], [],
    { model: 'gpt-6.1-sol@copilot', reasoningEffort: 'low' })
  assert.equal(f.posts[0]?.path, '/responses')
  assert.equal(f.posts[0]?.body.model, model.id)
  assert.deepEqual(f.posts[0]?.body.reasoning, { effort: 'low' })
  assert.equal(result.usage?.costs?.[0]?.currency, 'AI_CREDITS')
  assert.ok(Math.abs(result.usage!.costs![0].amount - 1.1338) < 1e-10)
  assert.equal(result.usage?.costIncomplete, true, 'unreported cache writes keep the estimate a lower bound')
})

for (const id of ['grok-4.5', 'grok-4.6', 'grok-4.7', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-luna', 'gpt-6-sol']) {
  test(`${id}: qualified Copilot selection returns nonzero AI credit estimates`, async t => {
    const chat = id.startsWith('grok-')
    const f = fixture(t, { data: [{ ...astra, id, supported_endpoints: [chat ? '/chat/completions' : '/responses'] }] })
    f.reply(Response.json(chat
      ? { ...chatReply, model: id, usage: { prompt_tokens: 10_000, completion_tokens: 1_000, total_tokens: 11_000, prompt_tokens_details: { cached_tokens: 8_000 } } }
      : { ...responsesReply, model: id, usage: { input_tokens: 10_000, output_tokens: 1_000, total_tokens: 11_000, input_tokens_details: { cached_tokens: 8_000 } } }))
    const provider = new AggregatedProvider(new Map([['copilot', f.provider]]), 'copilot')
    const result = await provider.chat([{ role: 'user', content: 'Synthetic pricing coverage' }], [], { model: `${id}@copilot` })
    assert.equal(f.posts[0]?.body.model, id)
    assert.equal(result.usage?.costs?.[0]?.currency, 'AI_CREDITS')
    assert.ok(result.usage!.costs![0].amount > 0)
    assert.equal(result.usage?.costIncomplete, chat ? undefined : true)
  })
}
