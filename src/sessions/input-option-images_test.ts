import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { AskTool } from '../tools/ask.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { inlineInputQuestionsSchema, parseInputRequest, type InputRecord } from './input-request.ts'
import { InputRequests } from './input-requests.ts'
import { validateOptionImages } from './input-option-images.ts'
import { resolveSessionLocations } from './locality.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

const options = ['A', 'B', 'C', 'D']
const images = options.map(label => `uploads/mock/${label}.png`)
const visual = { content: 'Which layout?', options, images }
const state = { sessionId: 'web:chat-image', projectId: 'demo', segmentIndex: 0 }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=', 'base64')

test('inline ask keeps two text choices or pairs 2–6 unique labels with private raster paths', () => {
  const valid = (patch: Partial<typeof visual>) => inlineInputQuestionsSchema.safeParse([{ ...visual, ...patch }]).success
  assert.equal(valid({}), true)
  assert.equal(valid({ images: undefined }), false)
  assert.equal(valid({ images: undefined, options: ['A', 'B'] }), true)
  assert.equal(valid({ options: [...options, 'E', 'F'], images: [...images, 'uploads/方案 五.webp', 'uploads/6.jpg'] }), true)
  assert.equal(valid({ options: [...options, 'E', 'F', 'G'], images: [...images, 'uploads/5.gif', 'uploads/6.jpg', 'uploads/7.jpg'] }), false)
  assert.equal(valid({ options: ['A', ' B ', 'B', 'D'] }), false)
  assert.equal(valid({ images: images.slice(0, 3) }), false)
  for (const path of [images[0], 'https://example.org/a.png', 'data:image/png;base64,AA', 'uploads/../a.png', '/uploads/a.png', 'uploads/..\\a.png', 'uploads/%2e%2e/a.png', 'uploads/a.svg', 'uploads/a.jpg?secret']) {
    assert.equal(valid({ images: [...images.slice(0, 3), path] }), false, path)
  }
})

test('private image checks use only the owning session, on Main and with a Child workdir', () => withTempWorkspace(async home => {
  const locations = resolveSessionLocations(home, state)
  const dest = join(locations.sessionDataDir, 'uploads')
  await mkdir(dest, { recursive: true })
  await writeFile(join(dest, 'x.png'), png)
  await writeFile(join(dest, 'wrong.jpg'), png)
  await writeFile(join(dest, 'bad.png'), 'Not an image')
  await mkdir(join(home, 'other'))
  await writeFile(join(home, 'other', 'y.png'), png)
  await symlink(join(home, 'other'), join(dest, 'linked'), 'junction')
  const signal = new AbortController().signal
  const { workdir } = locations.workdir
  for (const loc of [locations, { ...locations, workdir: { available: true as const, locality: 'remote' as const, workdir } }]) {
    await validateOptionImages(loc, ['uploads/x.png'], signal)
    for (const file of ['missing.png', 'wrong.jpg', 'bad.png', 'linked/y.png']) {
      await assert.rejects(validateOptionImages(loc, ['uploads/' + file], signal), /existing session upload/)
    }
  }
  await assert.rejects(validateOptionImages({ ...locations, workdir: { available: true, locality: 'layerfs', workspace: 'layerfs:x', workdir } }, ['uploads/x.png'], signal), /private media/)
}))

for (const kind of ['jsonl', 'sqlite']) test(`${kind}: ask retains the exact image-to-label mapping and records only one label as the answer`, () => withTempWorkspace(async home => {
  const store = kind === 'jsonl' ? new JsonlSessionStore(home) : new SqliteSessionStore(home)
  const locations = resolveSessionLocations(home, state)
  await mkdir(join(locations.sessionDataDir, 'uploads/mock'), { recursive: true })
  for (const file of images) await writeFile(join(locations.sessionDataDir, file), png)
  const ready = Promise.withResolvers<void>()
  const inputs = new InputRequests({
    getState: () => state, resolveAgentName: () => 'general', assertAccess() {}, timeout: () => null,
    changed() {}, notify: async () => ready.resolve(),
    validateOptionImages: (_, paths, signal) => validateOptionImages(locations, paths, signal),
    write: record => store.appendRawEvents(record.request.origin.physicalId, [{ input_request: record }]),
  })
  try {
    const ctx = { ...state, channel: 'web', inputSource: 'user', toolCallId: 'choose', signal: AbortSignal.timeout(5000) } as unknown as ExecutionContext
    const ask = new AskTool(inputs)
    await assert.rejects(ask.execute({ questions: [{ ...visual, images: [...images.slice(0, 3), 'uploads/no.png'] }] }, ctx), /existing session upload/)
    assert.equal(inputs.get(state.sessionId, true), null)
    await assert.rejects(ask.execute({ questions: [visual] }, { ...ctx, isGroup: true }), /direct user turn/)
    const pending = ask.execute({ questions: [visual] }, ctx)
    await Promise.race([ready.promise, pending])
    const request = inputs.get(state.sessionId)!
    assert.deepEqual(request.questions, [visual])
    const reply = (option: string) => inputs.replyUserRound(state.sessionId, request.id, [{ option }], async () => assert.fail('not user media'))
    await assert.rejects(reply(images[0]), /exact options/)
    await reply('D')
    const receipt = JSON.parse(await pending as string)
    assert.equal(receipt.text, 'D')
    assert.deepEqual(receipt.answers, [{ option: 'D' }])
    assert.equal(receipt.media, undefined)
    const log = await Array.fromAsync(store.readSessionLog(request.origin.physicalId))
    const records = log.map(event => event.input_request as InputRecord)
    assert.deepEqual(parseInputRequest(records[0].request, state.sessionId).questions, [visual])
    assert.deepEqual(records.at(-1)?.answer, receipt)
  } finally { inputs.stop(); await inputs.settled(); store.close?.() }
}))

test('an in-flight image check cannot replace a pending request or publish after abort', async () => {
  const checked = Promise.withResolvers<void>()
  const records: InputRecord[] = []
  const inputs = new InputRequests({
    getState: () => state, resolveAgentName: () => 'general', assertAccess() {}, timeout: () => null,
    changed() {}, notify: async () => {}, validateOptionImages: () => checked.promise,
    write: async record => { records.push(record) },
  })
  const controller = new AbortController()
  const ctx = { ...state, channel: 'web', inputSource: 'user', signal: AbortSignal.timeout(5000) } as unknown as ExecutionContext
  try {
    const first = inputs.ask({ questions: [visual] }, ctx)
    const second = inputs.ask({ questions: [visual] }, { ...ctx, signal: controller.signal })
    const plain = inputs.ask('Current question', ctx)
    controller.abort()
    checked.resolve()
    await Promise.all([assert.rejects(first, /already has a pending/), assert.rejects(second, { name: 'AbortError' })])
    assert.equal(records.length, 1)
    assert.equal(records[0].request.question, 'Current question')
    await inputs.replyUser(state.sessionId, records[0].request.id, 'Hello')
    assert.equal((await plain).text, 'Hello')
  } finally { inputs.stop(); await inputs.settled() }
})
