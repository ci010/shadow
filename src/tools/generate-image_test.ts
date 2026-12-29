import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COPILOT_IMAGES_PATH, DEFAULT_COPILOT_IMAGE_MODEL, generateCopilotImage } from '../providers/copilot-images.ts'
import type { CopilotAuthenticator } from '../providers/copilot.ts'
import { generateOpenRouterImage, OPENROUTER_IMAGES_URL } from '../providers/openrouter-images.ts'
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
const fixtures: string[] = []
afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-generate-image-'))
  fixtures.push(dir)
  const context = { sessionId: 'web:image', physicalSessionId: 'image-segment', channel: 'web', admin: true,
    imageInputId: 'input', toolCallId: 'call', model: 'chat@openrouter',
    inputSource: 'user', signal: new AbortController().signal } as ExecutionContext
  const calls: { url: string; init?: RequestInit }[] = []
  const provider = { apiKey: 'fixture-secret' }
  let copilotValid = true
  const copilotAuth = {
    forInstance: () => copilotAuth,
    hasValidApiKey: () => copilotValid,
    getApiKey: async () => 'copilot-secret',
    getApiBase: () => 'https://api.githubcopilot.com',
  } as unknown as CopilotAuthenticator
  const tool = createGenerateImageTool({
    providers: () => ({ openrouter: provider, copilot: { type: 'copilot' } }),
    copilotAuth,
    ownerSession: () => true,
    sessionDirectory: () => dir,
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
  return { tool, tools, context, provider, calls,
    setCopilotValid: (valid: boolean) => { copilotValid = valid },
    invoke: (overrides: Partial<ExecutionContext> = {}, imageArgs: Record<string, unknown> = args) =>
      tools.execute('invoke_tool', { name: 'generate_image', args: imageArgs }, { ...context, toolCallName: 'invoke_tool', ...overrides }),
    contract: () => importer.readVirtual('generate_image', context) }
}

test('catalog discovery is passive; lazy invocation generates a chat image directly when credentials exist', async () => {
  const f = fixture()
  assert.equal(f.tools.has('generate_image'), false)
  assert.match(await f.contract(), /"name": "generate_image"/)
  assert.equal(f.tools.hasDynamic('generate_image'), false)
  assert.equal(f.calls.length, 0)
  const output = await f.invoke()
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

test('rejects non-owner, replay contexts and missing credentials', async () => {
  for (const override of [{ admin: false }, { inputSource: 'event' as const }, { recoveringToolCall: true },
    { scriptInvocation: true }, { javascriptInvocation: true }]) {
    const f = fixture()
    assert.match(String(await f.invoke(override)), /^Blocked:/)
    assert.equal(f.calls.length, 0)
  }
  const missing = fixture()
  missing.provider.apiKey = ''
  assert.match(String(await missing.tool.execute(args, missing.context)), /saved API key/)
})

test('the dynamic gateway rejects invalid image arguments without sending a request', async () => {
  const f = fixture()
  assert.match(String(await f.invoke({}, { model: 'example/image-model' })), /invalid arguments.*no tool was executed/)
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

test('copilot image generation runs directly with default model and sends Copilot headers', async () => {
  const f = fixture()
  const output = await f.invoke({}, { prompt: 'A minimal paper airplane icon', provider: 'copilot' })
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

test('copilot image generation rejects missing sign-in', async () => {
  const missing = fixture()
  missing.setCopilotValid(false)
  assert.match(String(await missing.tool.execute({ prompt: 'A fox', provider: 'copilot' }, missing.context)), /sign in to GitHub Copilot/)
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

const idleMs = 15 * 60_000
const flushReads = () => new Promise<void>(resolve => setImmediate(resolve))
const sanitizedFailure = (reason: string) => (error: unknown) => {
  assert.ok(error instanceof ToolOutcomeUnknownError)
  assert.match(error.message, new RegExp(`\\b${reason}\\b`))
  assert.match(error.message, /Charges may have occurred/)
  assert.doesNotMatch(error.message, /fixture-secret|private-prompt|remote-payload/)
  return true
}

test('image request times out after exactly 15 minutes without headers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let request!: AbortSignal
  const result = generateOpenRouterImage('fixture-secret', args.model, 'private-prompt', new AbortController().signal,
    (_url, init) => new Promise<Response>((_, reject) => {
      request = init!.signal!
      request.addEventListener('abort', () => reject(new Error('remote-payload')), { once: true })
    }))
  const failure = assert.rejects(result, sanitizedFailure('idle_timeout'))
  await flushReads()
  t.mock.timers.tick(idleMs - 1)
  assert.equal(request.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(request.aborted, true)
  await failure
})

test('headers and nonempty chunks each restart the image idle timer beyond 15 minutes total', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let body!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller } })
  const result = generateCopilotImage('https://api.githubcopilot.com', 'fixture-secret', DEFAULT_COPILOT_IMAGE_MODEL,
    args.prompt, new AbortController().signal, () => new Promise<Response>(resolve => {
      setTimeout(() => resolve(new Response(stream)), idleMs - 1)
    }))
  await flushReads()
  t.mock.timers.tick(idleMs - 1)
  await flushReads()
  for (const chunk of ['{"data":[', `{"b64_json":"${png}"}]}`]) {
    t.mock.timers.tick(idleMs - 1)
    body.enqueue(new TextEncoder().encode(chunk))
    await flushReads()
  }
  body.close()
  assert.equal((await result).image_url.url, `data:image/png;base64,${png}`)
})

test('image response errors distinguish invalid JSON, base64 and size without leaking payloads', async () => {
  for (const [reason, reply] of [
    ['invalid_json', new Response('remote-payload')],
    ['invalid_base64', Response.json({ data: [{ b64_json: 'remote-payload!' }] })],
    ['response_too_large', new Response('remote-payload', { headers: { 'content-length': '8388608' } })],
  ] as const) {
    await assert.rejects(generateOpenRouterImage('fixture-secret', args.model, 'private-prompt',
      new AbortController().signal, async () => reply), sanitizedFailure(reason))
  }
})

test('a stalled HTTP 200 body times out even if it sends empty chunks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const log = t.mock.method(console, 'info', () => {})
  let body!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller } })
  const result = generateCopilotImage('https://api.githubcopilot.com', 'fixture-secret', DEFAULT_COPILOT_IMAGE_MODEL,
    'private-prompt', new AbortController().signal, async () => new Response(stream))
  const failure = assert.rejects(result, sanitizedFailure('idle_timeout'))
  await flushReads()
  body.enqueue(new TextEncoder().encode('remote-payload'))
  await flushReads()
  t.mock.timers.tick(idleMs - 1)
  body.enqueue(new Uint8Array())
  await flushReads()
  t.mock.timers.tick(1)
  await failure
  const summary = log.mock.calls.map(call => call.arguments.join(' ')).join('\n')
  assert.match(summary, /idle_timeout/)
  assert.match(summary, /"responseBytes":14/)
  assert.doesNotMatch(summary, /fixture-secret|private-prompt|remote-payload/)
})

test('lazy tool contract permits prompt-free sibling rerolls with fresh admission', async () => {
  const f = fixture()
  const first = await f.invoke({ model: 'chat@copilot' }, { prompt: 'fox' })
  assert.ok(typeof first !== 'string' && first.content[0].type === 'text')
  const { generation } = JSON.parse(first.content[0].text)
  const repeat = await f.invoke({ imageInputId: 'next' }, { action: 'reroll', generation })
  assert.ok(typeof repeat !== 'string' && repeat.content[0].type === 'text')
  assert.equal(JSON.parse(repeat.content[0].text).rerollOf, generation)
  assert.equal(f.calls[0].url, `https://api.githubcopilot.com${COPILOT_IMAGES_PATH}`)
  assert.equal(f.calls[0].init?.body, f.calls[1].init?.body)
})
