import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { sessionWorkspacePath } from '../utils/paths.ts'
import type { OutboundMessage } from '../bus/events.ts'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { Bus } from '../bus/bus.ts'
import { AggregatedProvider } from '../providers/aggregated.ts'
import { CopilotProvider, type CopilotAuthenticator } from '../providers/copilot.ts'
import type { ChatMessage } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ReadTool } from '../tools/read.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { run } from '../video/process.ts'
import { BaseSession } from './base-session.ts'
import { channelMessageInput } from './input.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

const available = ['ffmpeg', 'ffprobe'].every(binary => {
  const result = spawnSync(binary, ['-v', 'error', '-protocols'], { encoding: 'utf8' })
  return result.status === 0 && /^\s+fd$/m.test(result.stdout.split('Output:')[0])
})
const model = 'gpt-6.3-astra'
const llm = { model: `${model}@account`, contextWindow: 128_000, temperature: 0 }
class VideoSession extends BaseSession {
  project() { return this.projectModelHistory(new AbortController().signal, false) }
  async send(content: string, signal = new AbortController().signal, media?: string[]) {
    const context = { channel: 'web', chatId: 'video', messageId: content, senderId: 'fixture' }
    const input = channelMessageInput({ ...context, content, media, timestamp: new Date().toISOString() })
    assert.equal(input.kind, 'message')
    await this.appendMessages(llm, await this.buildInputMessage(input, this.workspace))
    return this.runLlmLoop({ ...context, sessionId: this.id, physicalSessionId: this.physicalSessionId,
      tools: this.tools, signal }, llm, signal)
  }
}

const read = (call_id: string, path: string) => ({ type: 'function_call', name: 'read', call_id, arguments: JSON.stringify({ path }) })
const reference = { type: 'input_video_reference', execution: 'client', video_id: 'video_1' }
const metadata = { ...reference, type: 'video_metadata_call', id: 'vm_private', call_id: 'private-meta' }
const frames = (start: number) => ({ ...reference, type: 'video_read_call', id: `vr_private${start}`, call_id: `private-read${start}`,
  start_seconds: start, end_seconds: start + 1, modalities: ['frames', 'audio'], frames: { fps: 1 } })
const done = { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done' }] }
const references = (input: any[]) => input.flatMap(i => Array.isArray(i.content) ? i.content : []).filter(i => i.type === reference.type)
function checkHistory(items: any[]) {
  assert.doesNotMatch(JSON.stringify(items), /input_video_reference|video_(metadata|read)_call|image_url|base64,|encrypted_content|opaque-secret|private-(meta|read)|v[mr]_private/)
  const history = JSON.stringify(items)
  assert.doesNotMatch(history, /runtime-context-native-video/)
  for (const label of ['video.metadata', 'video.view', 'video_1']) assert.ok(history.includes(label), `missing ${label} in native video history`)
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: native video survives ordinary tools in order, but only readable history survives the turn`,
    { skip: available ? false : 'Needs FFmpeg and FFprobe with fd input support' }, async t => withTempWorkspace(async home => {
      const path = join(home, 'clip.mp4')
      await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=10:d=2',
        '-f', 'lavfi', '-i', 'sine=duration=2', '-c:a', 'aac', '-c:v', 'mpeg4', path])
      await writeFile(join(home, 'note.txt'), 'ordinary-result')
      const inputs: any[][] = []
      const outputs = [[read('clip', path)], [{ type: 'reasoning', summary: [], encrypted_content: 'opaque-secret' }, metadata],
        [frames(0)], [read('note', join(home, 'note.txt'))], [frames(1)], [done], [done]]
      t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        if (url.endsWith('/models')) return Response.json({ data: [{ id: model, supported_endpoints: ['/responses'] }] })
        assert.equal(url, 'https://synthetic.invalid/responses')
        const body = JSON.parse(typeof init.body === 'string' ? init.body : gunzipSync(init.body as Buffer).toString())
        assert.equal(body.model, model)
        inputs.push(body.input)
        // Never ask for a stale handle: report a missing replay at the wire assertion below.
        const output = inputs.length === 5 && !references(body.input).length ? [done] : outputs.shift() ?? [done]
        const response = { status: 'completed', model, output, usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } }
        return new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      })
      const provider = new CopilotProvider({ getRevision: () => 1, readModelsCache: () => ({ models: [{ id: model }] }),
        getApiBase: () => 'https://synthetic.invalid', getApiKey: async () => 'synthetic', writeModelsCache() {}, clearApiKey() {},
      } as unknown as CopilotAuthenticator)
      const store = new Store(join(home, '.sessions'))
      await store.init()
      const bus = new Bus()
      const live: OutboundMessage[] = []
      bus.on('message.outbound', msg => { if (msg.toolName?.startsWith('video.')) live.push(msg) })
      try {
        const tools = new Tools(home)
        tools.register(new ReadTool(home))
        const sessionId = 'web:video'
        const session = new VideoSession(home, sessionId, { sessionId, segmentIndex: 0, mode: 'session' }, [],
          new AggregatedProvider(new Map([['account', provider]]), 'account'), new SessionTools(tools, home), bus, store)
        await session.send('inspect')
        const [, attached, meta, first, replay, second] = inputs
        assert.deepEqual(references(attached), [reference])
        assert.match(attached.find(item => item.type === 'function_call_output' && item.call_id === 'clip').output, /turn label: video_1/)
        assert.equal(meta.at(-1).output.width, 160)
        assert.match(first.at(-1).output.frames[0].image_url, /^data:image\/jpeg;base64,\/9j/)
        assert.deepEqual(references(replay), [reference])
        assert.deepEqual(replay.slice(0, first.length), first, 'entire previous request, including reasoning and decoded frames, stays a prefix')
        const ordered = replay.filter(i => i.call_id)
        assert.deepEqual(ordered.map(i => [i.type, i.call_id]), [
          ['function_call', 'clip'], ['function_call_output', 'clip'], ['video_metadata_call', metadata.call_id],
          ['video_metadata_call_output', metadata.call_id], ['video_read_call', frames(0).call_id],
          ['video_read_call_output', frames(0).call_id], ['function_call', 'note'], ['function_call_output', 'note'],
        ])
        const refIndex = replay.findIndex(item => references([item]).length > 0)
        assert.ok(replay.indexOf(ordered[1]) < refIndex && refIndex < replay.indexOf(ordered[2]))
        assert.deepEqual(ordered.slice(2, 6), [metadata, meta.at(-1), frames(0), first.at(-1)])
        assert.match(JSON.stringify(ordered.at(-1).output), /ordinary-result/)
        assert.deepEqual(second.at(-2), frames(1))
        assert.equal(second.at(-1).output.frames[0].timestamp_seconds, 1)
        assert.match(second.at(-1).output.frames[0].image_url, /^data:image\/jpeg;base64,\/9j/)
        await session.send('recap')
        assert.equal(inputs.length, 7)
        checkHistory(inputs[6])
        const uploads = join(sessionWorkspacePath(home, sessionId), 'uploads')
        await mkdir(uploads, { recursive: true })
        const upload = join(uploads, 'admitted.mp4')
        await writeFile(upload, await readFile(path))
        const audio = join(uploads, 'sound.wav')
        await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.25', audio])
        for (const media of [[audio, upload], [upload, audio]]) {
          await session.send('inspect newly attached clip', undefined, media)
          const wire = inputs.at(-1)!
          assert.deepEqual(references(wire), [reference])
          const owner = wire.find(item => references([item]).length)
          assert.equal(owner.role, 'user')
          assert.match(JSON.stringify(owner), /inspect newly attached clip/)
          assert.equal(wire.flatMap(item => item.content ?? []).filter(part => part.type === 'input_audio').length, 1)
          assert.doesNotMatch(JSON.stringify(wire), /runtime-context-native-video|in tool-result order/)
        }
        await session.send('recap without new video')
        assert.deepEqual(references(inputs.at(-1)!), [])
        const log = await Array.fromAsync(store.readSessionLog(session.physicalSessionId))
        checkHistory(log)
        const messages = log.filter(row => row.role) as unknown as ChatMessage[]
        const calls = messages.flatMap(m => m.tool_calls ?? [])
        assert.deepEqual(calls.map(c => c.function.name), ['read', 'video.metadata', 'video.view', 'read', 'video.view'])
        assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), calls.map(c => c.id))
        assert.equal(new Set(calls.map(c => c.id)).size, 5)
        assert.equal(JSON.parse(calls[2].function.arguments).startSeconds, 0)
        const views = messages.filter(m => m.role === 'tool' && m.name === 'video.view').map(m => JSON.parse(String(m.content)))
        assert.deepEqual(views.map(v => v.preview.frames[0].time), [0, 1])
        assert.match(views[0].preview.frames[0].path, /^uploads\/native-video\/[0-9a-f]{64}\.jpeg$/)
        const dir = sessionWorkspacePath(home, sessionId)
        assert.equal(await readFile(join(dir, views[0].preview.frames[0].path), 'base64'), first.at(-1).output.frames[0].image_url.split(',')[1])
        assert.equal(await readFile(join(dir, views[1].preview.audio.path), 'base64'), second.at(-1).output.audio.audio_url.split(',')[1])
        assert.deepEqual(live.map(m => m.event), Array(3).fill(['tool_call', 'tool_result']).flat())
        assert.deepEqual(live.filter(m => m.event === 'tool_result').map(m => m.content),
          messages.filter(m => m.role === 'tool' && m.name?.startsWith('video.')).map(m => m.content))
        assert.doesNotMatch(JSON.stringify(inputs), /uploads\/native-video|native_video_|runtime-context-native-video/)
        assert.doesNotMatch(JSON.stringify(inputs.slice(0, 6)), /Historical video\./)
        const summaries = inputs[6].filter(i => i.role === 'assistant' && typeof i.content === 'string' && i.content.startsWith('Historical video.'))
        assert.equal(summaries.length, 3)
        assert.match(summaries[0].content, /"width":160/)
        assert.match(summaries[2].content, /"startSeconds":1/)
        assert.match(summaries[2].content, /"frames":1/)
        assert.doesNotMatch(JSON.stringify(summaries), /preview|data:|\.wav|\.jpeg/)
        assert.doesNotMatch(JSON.stringify(live), /data:|opaque-secret|private-read|private-meta/)
        // A reloaded transcript can rebuild summaries, never the decoder or previews.
        const restored = new VideoSession(home, sessionId, session.getState(), messages, provider, new SessionTools(tools, home), bus, store)
        const projected = await restored.project()
        assert.deepEqual(projected.filter(m => String(m.content).startsWith('Historical video.')).map(m => m.content), summaries.map(m => m.content))
        const lastView = messages.findLastIndex(m => m.name === 'video.view')
        const legacy: ChatMessage = { role: 'user', name: 'runtime-context', content: [
          { type: 'text', text: `<event type="runtime-context-native-video" source="runtime-context" event-id="${crypto.randomUUID()}" />` },
          { type: 'text', text: 'legacy observation' },
        ] }
        messages.splice(lastView + 1, 0, legacy)
        const old = await restored.project()
        assert.ok(JSON.stringify(old).includes('legacy observation'))
        assert.equal(old.filter(m => String(m.content).startsWith('Historical video.')).length, 2)
      } finally { store.close?.(); bus.stopAll() }
    }))
}

test('cancellation drains the bound handler and closes its visible pair before the turn exits', async () =>
  withTempWorkspace(async home => {
    const store = new JsonlSessionStore(join(home, '.sessions'))
    await store.init()
    const bus = new Bus()
    const abort = new AbortController()
    const events: string[] = []
    bus.on('message.outbound', msg => { if (msg.toolName === 'video.view') events.push(msg.event) })
    const sessionId = 'web:abort-video'
    const tools = new Tools(home)
    const { transientToolResult } = await import('../tools/tool.ts')
    tools.register({ name: 'read', description: 'fixture', parameters: { type: 'object', properties: {} },
      async execute(_, ctx) {
        await ctx.attachNativeMedia!(ctx.toolCallId!, async () => ({ kind: 'video', async read() { throw new Error('unused') } }))
        return transientToolResult([{ type: 'text', text: 'video' }], 'prepared')
      } })
    let requests = 0
    const session = new VideoSession(home, sessionId, { sessionId, segmentIndex: 0, mode: 'session' }, [],
      new AggregatedProvider(new Map([['account', { name: 'copilot', listModels: () => [model], async chat(_, __, options) {
        if (!requests++) return { content: null, toolCalls: [{ id: 'first', name: 'read', arguments: {} }] }
        await options.dispatchNativeTool!({ call: { name: 'video.view', id: `native_video_${crypto.randomUUID()}`, arguments: { videoId: 'video_1' } },
          async execute() {
            abort.abort()
            await new Promise(resolve => setImmediate(resolve))
            events.push('decoder stopped')
            throw abort.signal.reason
          } })
        throw new Error('unexpected continuation')
      } }]]), 'account'), new SessionTools(tools, home), bus, store)
    try {
      await assert.rejects(session.send('inspect', abort.signal), { name: 'AbortError' })
      assert.deepEqual(events, ['tool_call', 'decoder stopped', 'tool_result'])
      assert.equal(session.history.at(-1)?.content, '{"status":"aborted"}')
      assert.equal(session.history.at(-2)?.tool_calls?.[0].id, session.history.at(-1)?.tool_call_id)
    } finally { store.close?.(); bus.stopAll() }
  }))

test('bound metadata and view share read permissions and tool budgets without registering a callable function', async () => {
  const tools = new Tools('.')
  tools.register(new ReadTool('.'))
  let calls = 0
  const operation = { call: { name: 'video.view', id: 'private', arguments: { videoId: 'video_1' } },
    async execute() { calls++; return { summary: { status: 'completed' } } } }
  const limited = new SessionTools(tools, '.')
  const context = { channel: 'web', chatId: 'test', sessionId: 'web:test', senderId: 'fixture', messageId: 'test',
    physicalSessionId: 'web-test-0', signal: new AbortController().signal, tools: limited }
  const blocked = new SessionTools(tools, '.', [])
  await assert.rejects(blocked.executeNativeRead(operation, context), /not available/)
  limited.setTrustedBudgets({ toolCalls: 1, inferenceRequests: 2, argumentBytes: 256 })
  await limited.executeNativeRead(operation, context)
  await assert.rejects(limited.executeNativeRead(operation, context), /budget exhausted/)
  assert.equal(calls, 1)
  assert.equal(limited.has('video.view'), false)
})
