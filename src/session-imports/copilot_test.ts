import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCopilot } from './copilot.ts'

function row(type: string, data: unknown) {
  return JSON.stringify({ type, data })
}

const prompt = row('user.message', { content: 'hello' })

test('projects only timeline content and correlates request/start/complete once', () => {
  const result = parseCopilot([
    '\uFEFF' + row('session.start', { sessionId: 'private', systemMessage: 'private' }),
    row('user.message', { content: '  hello\nworld', transformedContent: 'private', hostInstructionsBefore: ['private'] }),
    '',
    row('assistant.message', { content: 'ok', reasoningText: 'private', toolRequests: [
      { name: 'read', toolCallId: 'a', arguments: { path: 'file' }, mcpServerName: 'private' },
    ] }),
    row('tool.execution_start', { toolName: 'read', toolCallId: 'a' }),
    row('tool.execution_complete', { toolCallId: 'a', success: true, result: { content: 'output', detailedContent: 'private' } }),
    row('tool.execution_complete', { toolCallId: 'a', success: true }),
    '{"type":',
  ].join('\r\n'))
  assert.deepEqual(result, {
    title: 'hello world', skipped: 4, incomplete: 0, truncated: 0,
    events: [
      { line: 2, kind: 'user', text: '  hello\nworld' },
      { line: 4, kind: 'assistant', text: 'ok' },
      { line: 4, kind: 'call', tool: 'read', callId: 'a', text: '{"path":"file"}', status: 'success' },
      { line: 6, kind: 'result', tool: 'read', callId: 'a', text: 'output', status: 'success' },
    ],
  })
})

test('keeps orphan results and missing calls without guessing matches', () => {
  const result = parseCopilot([
    prompt,
    row('tool.execution_complete', { toolCallId: 'b', success: false, error: { message: 'denied', stack: 'private' } }),
    row('tool.execution_start', { toolName: 'run', toolCallId: 'b', arguments: 'example' }),
    row('assistant.message', { content: '', toolRequests: [null, { name: 'read', toolCallId: 'c' }] }),
    row('tool.execution_complete', { toolCallId: 'd', result: 'unknown' }),
  ].join('\n'))
  assert.equal(result.incomplete, 2)
  assert.deepEqual(result.events.slice(1), [
    { line: 2, kind: 'result', text: 'denied', callId: 'b', tool: 'run', status: 'failed' },
    { line: 3, kind: 'call', text: 'example', callId: 'b', tool: 'run', status: 'failed' },
    { line: 4, kind: 'call', text: '', callId: 'c', tool: 'read', status: 'missing' },
    { line: 5, kind: 'result', text: 'unknown', callId: 'd', status: 'unknown' },
  ])
})

test('rejects foreign or context-only logs and ignores malformed and injected rows', () => {
  const noise = [
    'null', 'invalid', '{"role":"user","content":"ignored"}',
    row('system.message', { content: 'instructions' }), row('assistant.message_delta', { deltaContent: 'delta' }),
    row('user.message', { source: 'skill-pdf', content: 'skill' }),
    row('user.message', { content: 'continue', isAutopilotContinuation: true }),
    row('assistant.message', { content: ['bad'] }), row('user.message', null),
    JSON.stringify({ checkpoint: true, type: 'user.message', data: { content: 'replay' } }),
  ].join('\n')
  for (const text of ['', noise, row('tool.execution_start', { toolName: 'read' })]) {
    assert.throws(() => parseCopilot(text), { message: 'unsupported_format' })
  }
  const result = parseCopilot(noise + '\n' + row('assistant.message', { content: 'answer' }))
  assert.equal(result.title, 'answer')
  assert.deepEqual(result.events, [{ line: 11, kind: 'assistant', text: 'answer' }])
})

test('clips event text without splitting surrogate pairs', () => {
  const result = parseCopilot(row('user.message', { content: 'a'.repeat(65_534) + '🙂b' }))
  assert.equal(result.truncated, 1)
  assert.equal(result.events[0].text, 'a'.repeat(65_534) + '…')
  assert.equal(result.title.length, 100)
})

test('bounds event fan-out and serialized output including repeated tool names', () => {
  const requests = Array.from({ length: 20_000 }, () => ({ name: 'read' }))
  assert.throws(() => parseCopilot(prompt + '\n' + row('assistant.message', { toolRequests: requests })), { message: 'too_large' })
  const rows = [prompt]
  for (let i = 0; i < 7500; i++) {
    rows.push(row('tool.execution_start', { toolName: 'a'.repeat(512), toolCallId: String(i) }))
    rows.push(row('tool.execution_complete', { toolCallId: String(i), success: true }))
  }
  assert.throws(() => parseCopilot(rows.join('\n')), { message: 'too_large' })
})
