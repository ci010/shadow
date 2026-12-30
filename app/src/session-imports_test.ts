import assert from 'node:assert/strict'
import test from 'node:test'
import { importClient } from './session-imports.ts'

test('single file uses scoped raw POST requests; save validates the matching chat response', async context => {
  const client = importClient('https://example.invalid/projects/项目/', '项目', new AbortController().signal)
  const file = new File(['{}'], 'fixture.jsonl')
  const meta = { id: 'a'.repeat(64), title: 'Example', count: 1, importedAt: '2026-01-01', skipped: 0, incomplete: 0, truncated: 0 }
  const saved = { sessionId: 'web:chat-example', duplicate: true, workspaceWarning: true }
  const responses = [meta, { ...meta, ...saved }, { ...meta, duplicate: true }, { ...meta, ...saved, id: 'b'.repeat(64) },
    { ...meta, ...saved, sessionId: 'other' }, { ...meta, ...saved, workspaceWarning: 1 }]
  context.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(init.method, 'POST')
    assert.equal(url.pathname + url.search, '/projects/%E9%A1%B9%E7%9B%AE/api/session-imports' + (responses[0] === meta ? '/preview' : `?previewId=${meta.id}`))
    const headers = new Headers(init.headers)
    assert.equal(headers.get('X-Shadow-Import-Project'), '%E9%A1%B9%E7%9B%AE')
    assert.equal(headers.get('Content-Type'), 'text/plain;charset=utf-8')
    assert.equal(init.body, file)
    return Response.json(responses.shift())
  })
  assert.deepEqual(await client.preview(file), meta)
  assert.deepEqual(await client.save(file, meta.id), saved)
  for (let i = 0; i < 4; i++) await assert.rejects(client.save(file, meta.id), /save/)
})
