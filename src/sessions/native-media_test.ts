import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { Bus } from '../bus/bus.ts'
import { AggregatedProvider } from '../providers/aggregated.ts'
import type { ChatMessage, LLMProvider } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ReadTool } from '../tools/read.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { sessionWorkspacePath } from '../utils/paths.ts'
import { BaseSession } from './base-session.ts'
import { channelMessageInput } from './input.ts'
import { privateMediaInputs, supportsNativeMedia } from './native-media.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

const model = 'gpt-6.3-astra'
const llm = { model: `${model}@account`, contextWindow: 128_000, temperature: 0 }
const wav = () => {
  const bytes = Buffer.alloc(3244)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  return bytes
}

test('native input requires the exact Copilot route, not an account name or model alias', () => {
  const provider: LLMProvider = { name: 'copilot', listModels: () => [], chat: async () => { throw new Error('unexpected') } }
  const routes = new AggregatedProvider(new Map([['account', provider], ['copilot', { ...provider, name: 'other' }]]), 'account')
  assert.ok(supportsNativeMedia(routes, model))
  assert.ok(supportsNativeMedia(routes, llm.model))
  assert.equal(supportsNativeMedia(routes, 'gpt-6.2-astra@account'), false)
  assert.equal(supportsNativeMedia(routes, `${model}@copilot`), false)
  assert.equal(supportsNativeMedia(routes, `${model}@missing`), false)
})

test('only session-private uploads become attachments; arbitrary file paths stay text', async () => withTempWorkspace(async home => {
  const path = join(home, 'a.wav')
  await writeFile(path, wav())
  const signal = new AbortController().signal
  assert.deepEqual(await privateMediaInputs(home, [path, 'uploads/../a.wav', 'https://example.invalid/x.mp4'], signal), [])
  await assert.rejects(privateMediaInputs(home, [path], AbortSignal.abort()), { name: 'AbortError' })
}))

class MediaSession extends BaseSession {
  async send(path?: string, spec = llm.model) {
    const context = { channel: 'web', chatId: 'av', messageId: 'turn', senderId: 'fixture' }
    const input = channelMessageInput({ ...context, content: 'Listen, then read again.', timestamp: new Date().toISOString(), media: path ? [path] : [] })
    assert.equal(input.kind, 'message')
    await this.appendMessages(llm, await this.buildInputMessage(input, this.workspace))
    const signal = new AbortController().signal
    return this.runLlmLoop({ ...context, sessionId: this.id, physicalSessionId: this.physicalSessionId,
      tools: this.tools, signal }, { ...llm, model: spec }, signal)
  }
}
const hasFFmpeg = /^\s+fd\s*$/m.test(spawnSync('ffmpeg', ['-v', 'error', '-protocols'], { encoding: 'utf8' }).stdout ?? '')
for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: capability snapshots follow the resolved route across replay, switching and compaction`, async () =>
    withTempWorkspace(async home => {
      const store = new Store(join(home, '.sessions'))
      await store.init()
      const bus = new Bus()
      try {
        const tools = new Tools(home)
        tools.register(new ReadTool(home))
        const other = 'gpt-6.2-astra@account'
        const snapshots = (messages: ChatMessage[]) => messages.filter(m => m.name === 'runtime-context' &&
          JSON.stringify(m.content).includes('runtime-context-model-capabilities'))
        const counts: number[] = []
        const provider: LLMProvider = { name: 'copilot', listModels: () => [model, 'gpt-6.2-astra'], async chat(messages, defs, options) {
          assert.doesNotMatch(JSON.stringify(defs), /v:uploads|video_read/)
          const events = snapshots(messages)
          counts.push(events.length)
          if (options.model === model) assert.match(JSON.stringify(events.at(-1)), /v:uploads/)
          else if (events.length) assert.match(JSON.stringify(events.at(-1)), /Snapshot cleared/)
          return { content: 'done', toolCalls: [] }
        } }
        const routes = new AggregatedProvider(new Map([['account', provider]]), 'account')
        const make = (segmentIndex: number, history: ChatMessage[] = []) => new MediaSession(home, 'web:av',
          { sessionId: 'web:av', segmentIndex, mode: 'session' }, history, routes, new SessionTools(tools, home), bus, store)
        const session = make(0)
        await session.send(undefined, other)
        await session.send()
        const history = (await Array.fromAsync(store.readSessionLog(session.physicalSessionId))).filter(row => row.role) as unknown as ChatMessage[]
        assert.equal(snapshots(history).length, 1)
        const restored = make(0, history)
        await restored.send()
        await restored.send(undefined, other)
        await restored.send(undefined, other)
        await restored.send()
        await make(1).send()
        assert.deepEqual(counts, [0, 1, 1, 2, 2, 3, 1])
      } finally { store.close?.(); bus.stopAll() }
    }))

  test(`${Store.name}: Web attachment and direct read each last one inference, without durable payloads`,
    { skip: hasFFmpeg ? false : 'FFmpeg fd unavailable' }, async () => withTempWorkspace(async home => {
      const sessionId = 'web:av'
      const root = sessionWorkspacePath(home, sessionId)
      const path = join(root, 'uploads', 'a.wav')
      await mkdir(join(root, 'uploads'), { recursive: true })
      await writeFile(path, wav())
      const store = new Store(join(home, '.sessions'))
      await store.init()
      try {
        const tools = new Tools(home)
        tools.register(new ReadTool(home))
        let round = 0
        let prefix: ChatMessage[] = []
        const provider: LLMProvider = { name: 'copilot', listModels: () => [model], async chat(messages, _, options) {
          assert.deepEqual(messages.slice(0, prefix.length), prefix)
          prefix = structuredClone(messages)
          assert.equal(options.model, model)
          assert.doesNotMatch(JSON.stringify(messages), /base64,|audio_url/)
          if (++round <= 2) {
            const media = options.nativeMedia
            assert.equal(media?.length, 1)
            const reply = await media![0].read({ kind: 'audio' }, options.signal)
            assert.ok(reply.kind === 'audio' && reply.audio_url.startsWith('data:audio/wav;base64,'))
            if (round === 2) assert.match(JSON.stringify(messages), /native media not retained/)
            return { content: null, toolCalls: [{ id: `read${round}`, name: 'read', arguments: { path: round === 1 ? (Store === SqliteSessionStore ? 'v:uploads/a.wav' : path) : root } }] }
          }
          assert.equal(options.nativeMedia, undefined)
          return { content: 'done', toolCalls: [] }
        } }
        const session = new MediaSession(home, sessionId, { sessionId, segmentIndex: 0, mode: 'session' }, [],
          new AggregatedProvider(new Map([['account', provider]]), 'account'), new SessionTools(tools, home), new Bus(), store)
        await session.send(path)
        assert.equal(round, 3)
        const log = JSON.stringify(await Array.fromAsync(store.readSessionLog(session.physicalSessionId)))
        assert.match(log, /native media not retained/)
        assert.doesNotMatch(log, /base64,|audio_url|attached for this inference/)
      } finally { store.close?.() }
    }))
}
