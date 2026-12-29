import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { CopilotAuthenticator } from '../providers/copilot.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { createGenerateImageTool, createImageSessionTool } from '../tools/generate-image.ts'
import { ToolOutcomeUnknownError, type ToolResult } from '../tools/tool.ts'
import type { ImageOptions } from './route.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII='
const edited = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
function fixture(dir: string) {
  const requests: RequestInit[] = []
  let call = 0
  let failAt: number | undefined
  let expiredAt: number | undefined
  const auth = { forInstance: () => auth, hasValidApiKey: () => true,
    getApiKey: async () => { if (requests.length === expiredAt) throw new Error('fixture-expired'); return 'fixture-key' }, getApiBase: () => 'https://api.githubcopilot.com' } as unknown as CopilotAuthenticator
  const options: ImageOptions = {
    providers: () => ({ openrouter: { apiKey: 'other-key' }, 'acct-copilot': { type: 'copilot' } }),
    sessionDirectory: () => dir, ownerSession: () => true, copilotAuth: auth,
    send: async (_url, init) => {
      requests.push(init!)
      if (requests.length === failAt) return new Response('broken')
      return Response.json({ data: [{ b64_json: init?.body instanceof FormData ? edited : png }], usage: { total_tokens: 47 } })
    },
  }
  const context = () => ({ inputSource: 'user', sessionId: 'web:test', channel: 'web', physicalSessionId: 'part1',
    admin: true, projectId: 'test', imageInputId: 'input-1', toolCallId: `call-${++call}`, model: 'chat@acct-copilot',
    signal: new AbortController().signal }) as ExecutionContext
  // Rebuild the tools every time: no in-memory state is required for continuation.
  const draw = (args: Record<string, unknown>, overrides?: Partial<ExecutionContext>) =>
    createGenerateImageTool(options).execute(args, { ...context(), ...overrides })
  const manage = (args: Record<string, unknown>) => createImageSessionTool(options).execute(args, context())
  return { draw, manage, requests, options, fail: (index: number) => { failAt = index }, expire: (n: number) => { expiredAt = n } }
}
function receipt(result: ToolResult, i = 0) {
  assert.ok(typeof result !== 'string', String(result))
  const part = result.content[i * 2]
  assert.equal(part.type, 'text')
  return JSON.parse(part.text)
}

test('session survives physical handoff; edit and reroll use original bytes, account and branch context', () => withTempWorkspace(async dir => {
  const { draw, manage, requests } = fixture(dir)
  const first = receipt(await draw({ prompt: 'Station', instructions: 'Sunset' }))
  assert.equal(first.provider, 'acct-copilot')
  assert.equal(await readFile(first.path, 'base64'), png)
  const { session } = first
  const second = receipt(await draw({ action: 'edit', source: first.generation, prompt: 'Long hair' },
    { physicalSessionId: 'part2', model: 'other@openrouter' }))
  assert.equal(second.session, session)
  assert.equal(second.parent, first.generation)
  assert.equal(await readFile(second.path, 'base64'), edited)
  await manage({ action: 'context', session, instructions: 'Winter' })
  const batch = await draw({ action: 'reroll', generation: second.generation, count: 2 })
  const [left, right] = [receipt(batch), receipt(batch, 1)]
  assert.notEqual(left.generation, right.generation)
  assert.equal(left.parent, first.generation)
  assert.equal(right.rerollOf, second.generation)
  assert.equal(right.asset, second.asset)
  assert.equal((await readdir(join(dir, 'uploads', 'tool-images'))).length, 2)
  for (const { body } of requests.slice(1)) {
    assert.ok(body instanceof FormData)
    assert.equal(body.get('prompt'), 'Sunset\n\nLong hair')
    assert.equal(Buffer.from(await (body.get('image') as Blob).arrayBuffer()).toString('base64'), png)
  }
  const tree = JSON.parse(await manage({ action: 'inspect', session }))
  assert.equal(tree.selected, first.generation)
  assert.equal(tree.nodes.length, 4)
  assert.equal(tree.instructions, 'Winter')
  const selected = JSON.parse(await manage({ action: 'select', session, generation: right.generation }))
  assert.equal(selected.path, right.path)
  const next = receipt(await draw({ action: 'edit', session, prompt: 'Snow' }))
  assert.equal(next.parent, right.generation)
  const detail = JSON.parse(await manage({ action: 'inspect', session, generation: next.generation }))
  assert.equal(detail.source, right.asset)
  assert.equal(detail.effectivePrompt, 'Sunset\n\nSnow')
  assert.deepEqual(detail.usage, { totalTokens: 47 })
  assert.equal(requests.length, 5)
  assert.doesNotMatch(await readFile(join(dir, 'image-sessions.json'), 'utf8'), /fixture-key|other-key|base64/)
}))

test('partial batch stops, unknown dispatch cannot repeat; fresh input can reroll with identical intent', () => withTempWorkspace(async dir => {
  const { draw, manage, requests, fail } = fixture(dir)
  const args = { prompt: 'fox', count: 3 }
  fail(2)
  await assert.rejects(draw(args, { toolCallId: 'same' }), ToolOutcomeUnknownError)
  const [info] = JSON.parse(await manage({ action: 'list' }))
  const { nodes } = JSON.parse(await manage({ action: 'inspect', session: info.session }))
  assert.deepEqual(nodes.map((n: { status: string }) => n.status), ['completed', 'unknown'])
  assert.match(String(await draw(args, { toolCallId: 'same' })), /Already admitted/)
  assert.equal(requests.length, 2)
  const fresh = receipt(await draw({ action: 'reroll', generation: nodes[1].generation }, { imageInputId: 'input-2', toolCallId: 'same' }))
  assert.equal(fresh.rerollOf, nodes[1].generation)
  assert.equal(requests.length, 3)
  assert.equal(requests[1].body, requests[2].body)
}))

test('no edits by prompt substitution, no arbitrary sources, no recovery dispatch, no malformed history overwrite', () => withTempWorkspace(async dir => {
  const { draw, requests } = fixture(dir)
  const first = receipt(await draw({ prompt: 'A'.repeat(3500) }))
  for (const args of [
    { action: 'edit', source: first.path, prompt: 'x', provider: 'openrouter' },
    { action: 'edit', source: '../a.png', prompt: 'x' },
    { action: 'reroll', generation: first.generation, prompt: 'unexpected' },
    { prompt: 'x', count: 5 }, { prompt: 'x', provider: 'unknown' },
  ]) assert.match(String(await draw(args)), /^Error:/)
  assert.match(String(await draw({ prompt: 'x' }, { imageInputId: undefined })), /^Blocked:/)
  assert.match(String(await draw({ prompt: 'x' }, { sessionId: 'web:other' })), /another conversation/)
  const manifest = join(dir, 'image-sessions.json')
  await writeFile(manifest, '{')
  assert.match(String(await draw({ prompt: 'x' })), /^Error:/)
  assert.equal(await readFile(manifest, 'utf8'), '{')
  assert.equal(requests.length, 1)
}))

test('stop the paid batch even if a subsequent draw fails before dispatch', () => withTempWorkspace(async dir => {
  const { draw, requests, expire } = fixture(dir)
  expire(1)
  await assert.rejects(draw({ prompt: 'test', count: 3 }), error => error instanceof ToolOutcomeUnknownError && /1 completed/.test(error.message))
  assert.equal(requests.length, 1)
}))

test('private upload follows a bare model’s primary provider; saved path links to the same branch', () => withTempWorkspace(async dir => {
  const { draw, options, requests } = fixture(dir)
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(dir, 'uploads'))
  await writeFile(join(dir, 'uploads', 'test.png'), Buffer.from(png, 'base64'))
  const edit = { action: 'edit', prompt: 'evening', source: 'uploads/test.png' }
  options.primaryProvider = () => 'openai'
  assert.match(String(await draw(edit, { model: 'bare-name' })), /no image was sent/)
  assert.equal(requests.length, 0)
  options.primaryProvider = () => 'acct-copilot'
  const first = receipt(await draw(edit, { model: 'bare-name' }))
  const next = receipt(await draw({ ...edit, source: first.path }))
  assert.equal(next.parent, first.generation)
  assert.equal(next.session, first.session)
  assert.equal(requests.length, 2)
}))
