import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COPILOT_IMAGES_PATH, DEFAULT_COPILOT_IMAGE_MODEL, generateCopilotImage } from '../providers/copilot-images.ts'
import type { CopilotAuthenticator } from '../providers/copilot.ts'
import { generateOpenRouterImage, OPENROUTER_IMAGES_URL } from '../providers/openrouter-images.ts'
import { YieldManager } from '../sessions/yield.ts'
import type { YieldRequest } from '../sessions/yield-contract.ts'
import type { ExecutionContext } from './context.ts'
import { createGenerateImageTool } from './generate-image.ts'
import { InvokeTool } from './invoke-tool.ts'
import { ImportTool } from './load-tool.ts'
import { ReadTool } from './read.ts'
import { SessionTools, Tools } from './registry.ts'
import { ToolOutcomeUnknownError } from './tool.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII='
const response = () => Response.json({ data: [{ b64_json: png, media_type: 'image/png' }] })
const args = { prompt: 'A tiny fox', model: 'example/image-model' }
function fixture() {
  const published = Promise.withResolvers<YieldRequest>()
  const context = { sessionId: 'web:image', physicalSessionId: 'image-segment', channel: 'web', admin: true,
    inputSource: 'user', signal: new AbortController().signal } as ExecutionContext
  const yields = new YieldManager({
    getState: sessionId => ({ sessionId, segmentIndex: 0 }), getPolicy: () => ({ timeoutMs: null }),
    notifyParent: async () => {}, notifyUser: async () => {},
    changed: id => { const request = yields.get(id); if (request) published.resolve(request) },
    journal: {
      open: async request => ({ ...request, origin: { physicalId: context.physicalSessionId } }),
      write: async () => {},
    },
  })
  const calls: { url: string; init?: RequestInit }[] = []
  const provider = { apiKey: 'fixture-secret' }
  let copilotValid = true
  let copilotRevision = 1
  const copilotAuth = {
    forInstance: () => copilotAuth,
    hasValidApiKey: () => copilotValid,
    getRevision: () => copilotRevision,
    getApiKey: async () => 'copilot-secret',
    getApiBase: () => 'https://api.githubcopilot.com',
  } as unknown as CopilotAuthenticator
  const tool = createGenerateImageTool({
    providers: () => ({ openrouter: provider, copilot: { type: 'copilot' } }),
    copilotAuth,
    ownerSession: () => true,
    askOwner: yields.askOwner.bind(yields),
    send: async (url, init) => { calls.push({ url: String(url), init }); return response() },
  })
  const importer = new ImportTool(new Map(), '.')
  importer.registerBuiltin('generate_image', tool)
  const base = new Tools('.')
  base.register(new ReadTool('.'))
  base.register(new InvokeTool(importer))
  const tools = new SessionTools(base, '.')
  tools.setExecutionScope('session', [])
  context.tools = tools
  return { tool, tools, context, provider, calls, published: published.promise,
    setCopilotValid: (valid: boolean) => { copilotValid = valid },
    bumpCopilotRevision: () => { copilotRevision++ },
    invoke: (overrides: Partial<ExecutionContext> = {}, imageArgs: Record<string, unknown> = args) =>
      tools.execute('invoke_tool', { name: 'generate_image', args: imageArgs }, { ...context, toolCallName: 'invoke_tool', ...overrides }),
    contract: () => importer.readVirtual('generate_image', context),
    answer: (request: YieldRequest, option: string) => yields.answerUser(context.sessionId, request.id, option) }
}

test('catalog discovery is passive; lazy invocation waits for confirmation and returns a chat image', async () => {
  const f = fixture()
  assert.equal(f.tools.has('generate_image'), false)
  assert.match(await f.contract(), /"name": "generate_image"/)
  assert.equal(f.tools.hasDynamic('generate_image'), false)
  assert.equal(f.calls.length, 0)
  const result = f.invoke()
  const request = await f.published
  assert.equal(request.ownerOnly, true)
  assert.match(request.question, /example\/image-model\.\n\nA tiny fox$/)
  assert.doesNotMatch(request.question, /fixture-secret/)
  assert.equal(f.calls.length, 0)
  await f.answer(request, request.options[0])
  const output = await result
  assert.equal(f.calls.length, 1)
  assert.equal(f.tools.hasDynamic('generate_image'), true)
  assert.ok(!f.tools.getDefinitions().some(definition => definition.function.name === 'generate_image'))
  const [{ url, init }] = f.calls
  assert.equal(url, OPENROUTER_IMAGES_URL)
  assert.equal(init?.method, 'POST')
  assert.equal(init?.redirect, 'error')
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-secret')
  assert.deepEqual(JSON.parse(String(init?.body)), { ...args, response_format: 'b64_json' })
  assert.ok(typeof output !== 'string')
  assert.deepEqual(output.content[1], { type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'auto' } })
  assert.doesNotMatch(JSON.stringify(output), /fixture-secret/)
})

test('rejects non-owner and replay contexts, decline, missing credentials and credentials changed while waiting', async () => {
  for (const override of [{ admin: false }, { inputSource: 'event' as const }, { recoveringToolCall: true },
    { scriptInvocation: true }, { javascriptInvocation: true }]) {
    const f = fixture()
    assert.match(String(await f.invoke(override)), /^Blocked:/)
    assert.equal(f.calls.length, 0)
  }
  const missing = fixture()
  missing.provider.apiKey = ''
  assert.match(String(await missing.tool.execute(args, missing.context)), /saved API key/)
  for (const changed of [false, true]) {
    const f = fixture()
    const result = f.invoke()
    const request = await f.published
    if (changed) f.provider.apiKey = 'rotated'
    await f.answer(request, changed ? request.options[0] : request.defaultOption)
    assert.match(String(await result), /^Blocked:/)
    assert.equal(f.calls.length, 0)
  }
})

test('the dynamic gateway rejects invalid image arguments without sending a request', async () => {
  const f = fixture()
  assert.match(String(await f.invoke({}, { model: 'example/image-model' })), /invalid arguments.*no tool was executed/)
  assert.equal(f.calls.length, 0)
})

test('cancellation while awaiting confirmation sends no request', async () => {
  const f = fixture()
  const controller = new AbortController()
  const result = f.invoke({ signal: controller.signal })
  const rejected = assert.rejects(result, { name: 'AbortError' })
  await f.published
  controller.abort()
  await rejected
  assert.equal(f.calls.length, 0)
})

test('request abort is forwarded, reported as ambiguous, and not retried', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(generateOpenRouterImage('fixture-secret', 'example/image', 'fox', controller.signal,
    async (_url, init) => {
      calls++
      controller.abort()
      assert.equal(init?.signal?.aborted, true)
      return response()
    }), ToolOutcomeUnknownError)
  assert.equal(calls, 1)
})

test('unsafe, oversized and ambiguous image responses are sanitized and never retried', async () => {
  const signal = new AbortController().signal
  const outcomes = [
    () => new Response('fixture-secret', { status: 503 }),
    () => Response.json({ data: [{ url: 'https://example.test/fixture-secret' }] }),
    () => Response.json({ data: [{ b64_json: png, media_type: 'image/svg+xml' }] }),
    () => new Response(new Uint8Array(8 * 1024 * 1024)),
    () => { throw new Error('fixture-secret') },
  ]
  for (const outcome of outcomes) {
    let calls = 0
    await assert.rejects(generateOpenRouterImage('fixture-secret', 'example/image', 'fox', signal,
      async () => { calls++; return outcome() }), error => error instanceof ToolOutcomeUnknownError &&
      /Charges may have occurred/.test(error.message) && !error.message.includes('fixture-secret'))
    assert.equal(calls, 1)
  }
})

test('copilot image generation waits for confirmation, uses default model and sends Copilot headers', async () => {
  const f = fixture()
  const result = f.invoke({}, { prompt: 'A minimal paper airplane icon', provider: 'copilot' })
  const request = await f.published
  assert.equal(request.ownerOnly, true)
  assert.match(request.question, new RegExp(`Copilot.*${DEFAULT_COPILOT_IMAGE_MODEL}\\.\\n\\nA minimal paper airplane icon$`))
  assert.doesNotMatch(request.question, /copilot-secret/)
  assert.equal(f.calls.length, 0)
  await f.answer(request, request.options[0])
  const output = await result
  assert.equal(f.calls.length, 1)
  const [{ url, init }] = f.calls
  assert.equal(url, `https://api.githubcopilot.com${COPILOT_IMAGES_PATH}`)
  assert.equal(init?.method, 'POST')
  assert.equal(init?.redirect, 'error')
  const headers = new Headers(init?.headers)
  assert.equal(headers.get('authorization'), 'Bearer copilot-secret')
  assert.equal(headers.get('copilot-integration-id'), 'copilot-developer-app')
  assert.deepEqual(JSON.parse(String(init?.body)), {
    model: DEFAULT_COPILOT_IMAGE_MODEL,
    prompt: 'A minimal paper airplane icon',
    n: 1,
    response_format: 'b64_json',
  })
  assert.ok(typeof output !== 'string')
  assert.deepEqual(output.content[1], { type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'auto' } })
  assert.doesNotMatch(JSON.stringify(output), /copilot-secret/)
})

test('copilot image generation rejects missing sign-in and auth revision changes while waiting', async () => {
  const missing = fixture()
  missing.setCopilotValid(false)
  assert.match(String(await missing.tool.execute({ prompt: 'A fox', provider: 'copilot' }, missing.context)), /sign in to GitHub Copilot/)

  const changed = fixture()
  const result = changed.invoke({}, { prompt: 'A fox', provider: 'copilot' })
  const request = await changed.published
  changed.bumpCopilotRevision()
  await changed.answer(request, request.options[0])
  assert.match(String(await result), /^Blocked: the Copilot connection changed/)
  assert.equal(changed.calls.length, 0)
})

test('copilot image responses sanitize failures and never retry', async () => {
  const signal = new AbortController().signal
  let calls = 0
  await assert.rejects(generateCopilotImage('https://api.githubcopilot.com', 'copilot-secret', DEFAULT_COPILOT_IMAGE_MODEL, 'fox', signal,
    async () => { calls++; return new Response('copilot-secret', { status: 503 }) }),
    error => error instanceof ToolOutcomeUnknownError &&
      /Charges may have occurred/.test(error.message) && !error.message.includes('copilot-secret'))
  assert.equal(calls, 1)
})

