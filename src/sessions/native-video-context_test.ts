import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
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
  async send(content: string) {
    const context = { channel: 'web', chatId: 'video', messageId: content, senderId: 'fixture' }
    const input = channelMessageInput({ ...context, content, timestamp: new Date().toISOString() })
    assert.equal(input.kind, 'message')
    await this.appendMessages(llm, await this.buildInputMessage(input, this.workspace))
    const signal = new AbortController().signal
    return this.runLlmLoop({ ...context, sessionId: this.id, physicalSessionId: this.physicalSessionId,
      tools: this.tools, signal }, llm, signal)
  }
}

const read = (call_id: string, path: string) => ({ type: 'function_call', name: 'read', call_id, arguments: JSON.stringify({ path }) })
const reference = { type: 'input_video_reference', execution: 'client', video_id: 'video_1' }
const metadata = { ...reference, type: 'video_metadata_call', id: 'vm_private', call_id: 'private-meta' }
const frames = (start: number) => ({ ...reference, type: 'video_read_call', id: `vr_private${start}`, call_id: `private-read${start}`,
  start_seconds: start, end_seconds: start + 1, modalities: ['frames'], frames: { fps: 1 } })
const done = { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done' }] }
const references = (input: any[]) => input.flatMap(i => Array.isArray(i.content) ? i.content : []).filter(i => i.type === reference.type)
function checkHistory(items: any[]) {
  assert.doesNotMatch(JSON.stringify(items), /input_video_reference|video_(metadata|read)_call|image_url|base64,|encrypted_content|opaque-secret|private-(meta|read)|v[mr]_private/)
  const history = JSON.stringify(items.filter(i => JSON.stringify(i.content)?.includes('runtime-context-native-video')))
  for (const label of ['video_metadata', 'video_read', 'video_1']) assert.ok(history.includes(label), `missing ${label} in native video history`)
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: native video survives ordinary tools in order, but only readable history survives the turn`,
    { skip: available ? false : 'Needs FFmpeg and FFprobe with fd input support' }, async t => withTempWorkspace(async home => {
      const path = join(home, 'clip.mp4')
      await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=10:d=2', '-c:v', 'mpeg4', path])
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
      try {
        const tools = new Tools(home)
        tools.register(new ReadTool(home))
        const sessionId = 'web:video'
        const session = new VideoSession(home, sessionId, { sessionId, segmentIndex: 0, mode: 'session' }, [],
          new AggregatedProvider(new Map([['account', provider]]), 'account'), new SessionTools(tools, home), bus, store)
        await session.send('inspect')
        const [, attached, meta, first, replay, second] = inputs
        assert.deepEqual(references(attached), [reference])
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
        const log = await Array.fromAsync(store.readSessionLog(session.physicalSessionId))
        checkHistory(log)
        const messages = log.filter(row => row.role) as unknown as ChatMessage[]
        assert.deepEqual(messages.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), ['clip', 'note'])
        assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['clip', 'note'])
      } finally { store.close?.(); bus.stopAll() }
    }))
}
