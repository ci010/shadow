import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ToolOutcomeUnknownError } from '../tools/tool.ts'
import { MAX_IMAGE_BYTES } from '../utils/image-input.ts'
import { editCopilotImage, generateCopilotImage } from './copilot-images.ts'
import { copilotHeaders } from './copilot.ts'
import type { ImageUsage } from './image-request.ts'
import { generateOpenRouterImage } from './openrouter-images.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII='
const source = { bytes: Buffer.from(png, 'base64'), mime: 'image/png' }
const args = ['https://fixture.invalid///', 'private-token', 'fixture-model', 'private-prompt'] as const
const signal = new AbortController().signal
const response = (usage?: unknown) => Response.json({
  data: [{ b64_json: png }], output_format: 'png', usage, copilot_usage: { details: 'private-details' },
})

test('Copilot edit sends exactly one multipart image and reports only token counts', async t => {
  const log = t.mock.method(console, 'info', () => {})
  const calls: RequestInit[] = []
  const counts: ImageUsage[] = []
  const result = await editCopilotImage(...args, source, signal, async (url, init) => {
    assert.equal(url, 'https://fixture.invalid/v1/images/edits')
    calls.push(init!)
    return response({ input_tokens: 4, output_tokens: 5, total_tokens: 9, extra: 'private-extra' })
  }, usage => counts.push(usage))
  assert.equal(calls.length, 1)
  const [init] = calls
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.deepEqual(init.headers, { Authorization: 'Bearer private-token', ...copilotHeaders() })
  assert.ok(init.body instanceof FormData)
  assert.deepEqual([...init.body.keys()], ['model', 'prompt', 'image'])
  assert.equal(init.body.get('model'), args[2])
  assert.equal(init.body.get('prompt'), args[3])
  const image = init.body.get('image')
  assert.ok(image instanceof File)
  assert.equal(image.name, 'source.png')
  assert.equal(image.type, source.mime)
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), source.bytes)
  assert.equal(result.image_url.url, `data:image/png;base64,${png}`)
  assert.deepEqual(counts, [{ inputTokens: 4, outputTokens: 5, totalTokens: 9 }])
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private-|iVBOR|fixture.invalid/)
})

test('invalid, oversized, mismatched or cancelled edits never reach the provider', async () => {
  let calls = 0
  const send = async () => { calls++; return response() }
  for (const invalid of [
    { ...source, mime: 'image/gif' }, { ...source, mime: 'application/octet-stream' },
    { ...source, mime: 'image/jpeg' }, { ...source, bytes: Buffer.alloc(0) },
    { ...source, bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1) },
  ]) await assert.rejects(editCopilotImage(...args, invalid, signal, send))
  await assert.rejects(editCopilotImage(...args, source, AbortSignal.abort(), send), { name: 'AbortError' })
  assert.equal(calls, 0)
})

test('edit failures after dispatch remain ambiguous and never replay', async () => {
  let calls = 0
  await assert.rejects(editCopilotImage(...args, source, signal, async () => {
    calls++
    return new Response('private-body', { status: 503 })
  }), error => {
    assert.ok(error instanceof ToolOutcomeUnknownError)
    assert.match(error.message, /503.*Do not retry automatically/)
    assert.doesNotMatch(error.message, /private-/)
    return true
  })
  assert.equal(calls, 1)
})

test('generation callbacks accept partial usage and ignore invalid counts without losing images', async () => {
  const counts: ImageUsage[] = []
  const capture = (usage: ImageUsage) => counts.push(usage)
  await generateCopilotImage(...args, signal, async () => response({ input_tokens: 0, output_tokens: -1, total_tokens: '1' }), capture)
  await generateOpenRouterImage('key', 'model', 'prompt', signal, async () => response({ prompt_tokens: 3, completion_tokens: 4 }), capture)
  await generateCopilotImage(...args, signal, async () => response({ total_tokens: 1.5 }), capture)
  await generateCopilotImage(...args, signal, async () => response(), capture)
  assert.deepEqual(counts, [{ inputTokens: 0 }, { inputTokens: 3, outputTokens: 4 }])
  const image = await generateCopilotImage(...args, signal, async () => response({ total_tokens: 5 }), () => { throw new Error() })
  assert.equal(image.image_url.url, `data:image/png;base64,${png}`)
})
