import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { ChatMessage } from '../providers/provider.ts'
import { projectHistoryMessages } from '../shared/history-wire.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { diagnosisProjection } from './diagnosis.ts'
import { formatSessionHistory } from './history-view.ts'
import { PromptCaptureStore } from './prompt-capture.ts'
import { textHistoryMessage } from './video-history-text.ts'

const summary = { status: 'completed', frames: 1, audio: true, extra: null }
const output = {
  frames: [{ timestamp_seconds: 1, image_url: 'data:image/jpeg;base64,PRIVATEFRAME' }],
  audio: { start_seconds: 1, audio_url: 'data:audio/wav;base64,PRIVATEAUDIO' },
}
const message: ChatMessage = Object.freeze({ role: 'tool', name: 'video.view', tool_call_id: 'v',
  content: JSON.stringify({ ...summary, output }), video_output: output, video_refs: ['PRIVATEID'],
  video_round: { callId: 'v', items: ['PRIVATEREASONING'], index: 0 }, video_sources: [],
})

test('HTTP history keeps video previews but omits replay state even for legacy callers', () => {
  for (const display of [true, false]) {
    assert.deepEqual(projectHistoryMessages([message], display), [{ role: 'tool', name: 'video.view', tool_call_id: 'v', content: message.content }])
  }
})

test('scoped history and session text omit native media without rewriting other tools or users', () => {
  for (const name of ['video.view', 'video.metadata']) {
    const result = { ...message, name }
    assert.deepEqual(textHistoryMessage(result), { role: 'tool', name, tool_call_id: 'v', content: JSON.stringify(summary) })
    assert.match(formatSessionHistory([result]), /completed/)
    assert.doesNotMatch(formatSessionHistory([result]), /PRIVATE|base64/)
  }
  assert.equal(textHistoryMessage({ ...message, name: 'custom' }).content, message.content)
  assert.equal(textHistoryMessage({ ...message, role: 'user' }).content, message.content)
})

test('diagnosis retains frame timing but does not share raw video data or replay state', () => {
  const projection = diagnosisProjection(1024)
  const text = JSON.stringify(projection.project({ ...message, video_sources: ['PRIVATEPATH'] }))
  assert.match(text, /timestamp_seconds/)
  assert.doesNotMatch(text, /PRIVATE|base64/)
  assert.ok(projection.redactedPaths.includes('$.content.output.audio.audio_url'))
})

test('learning capture records omitted video payload before size checks and survives reload', async () => {
  await withTempWorkspace(async workspace => {
    const audit = { directory: join(workspace, 'audit'), now: () => 1000 }
    const store = new PromptCaptureStore('p', 2, 4096, audit)
    const context = { projectId: 'p', sessionId: 's', physicalSessionId: 'segment', turnId: 't', iteration: 0, provider: 'fixture' }
    store.capture(context, [{ ...message, content: String(message.content).replace('PRIVATEFRAME', 'PRIVATEFRAME'.repeat(1000)) }], [], { model: 'fixture' }, true)
    store.close()
    assert.doesNotMatch(readFileSync(join(audit.directory, 'provider-input.json'), 'utf8'), /PRIVATE|base64/)
    const restored = new PromptCaptureStore('p', 2, 4096, audit)
    const [entry] = restored.list('s')
    assert.equal(entry.payload, 'partial-fields-omitted')
    assert.equal(entry.messages?.[0]?.content, JSON.stringify(summary))
    assert.ok(entry.omissions?.some(item => item.field === 'content.output'))
    restored.close()
  })
})
