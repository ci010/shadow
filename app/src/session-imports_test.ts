import assert from 'node:assert/strict'
import test from 'node:test'
import { excerpts, importClient, maxLength, maxLines, sourceSelection } from './session-imports.ts'

test('selected tools on the same line retain their own text but share one reference', () => {
  const draft = excerpts([
    { kind: 'assistant', line: 7, text: 'Example' },
    { kind: 'call', line: 7, text: 'argument', tool: 'demo' },
    { kind: 'result', line: 9, text: 'done' },
  ])
  assert.deepEqual(draft.lines, [7, 9])
  assert.equal(draft.text, '#7 [assistant] Example\n\n#7 [call] demo: argument\n\n#9 [result] done')
  assert.match(excerpts([{ line: 1, kind: 'call', status: 'missing', text: 'x' }]).text, /\[call missing\]/)
  assert.equal(draft.clipped, false)
})

test('long selections preserve all references within the summary limit', () => {
  const events = Array.from({ length: maxLines }, (_, i) => ({ kind: 'user' as const, line: i + 1, text: '🍏'.repeat(500) }))
  const draft = excerpts(events)
  assert.ok(draft.text.length <= maxLength && draft.clipped)
  assert.equal(draft.text.split('…').length, maxLines + 1)
  assert.equal(Buffer.from(draft.text).toString(), draft.text)
  assert.throws(() => excerpts(events.concat(events)), RangeError)
})

test('import requests retain project scope, upload raw files only on POST and reject invalid metadata', async context => {
  const base = 'https://example.invalid/projects/fixture/'
  const client = importClient(base, 'fixture', new AbortController().signal)
  const file = new File(['{}'], 'fixture.jsonl')
  const meta = { id: 'a'.repeat(64), title: 'Example', count: 1, importedAt: '2026-01-01', skipped: 0, incomplete: 0, truncated: 0 }
  const responses = [
    { archives: [meta] }, meta, { ...meta, duplicate: true },
    { ...meta, events: [{ kind: 'user', line: 2, text: 'Example' }] }, { ok: true }, { ...meta, id: '..' },
  ]
  const calls: string[] = []
  context.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    calls.push(`${init.method} ${url.pathname}`)
    if (init.method === 'POST' && !url.pathname.endsWith('/preview')) assert.equal(url.searchParams.get('previewId'), meta.id)
    const headers = new Headers(init.headers)
    assert.equal(headers.get('X-Shadow-Import-Project'), 'fixture')
    if (init.method === 'POST') {
      assert.equal(headers.get('Content-Type'), 'text/plain;charset=utf-8')
      assert.equal(init.body, file)
    } else assert.equal(init.body, undefined)
    return Response.json(responses.shift())
  })
  assert.deepEqual(await client.list(), [meta])
  assert.deepEqual(await client.preview(file), meta)
  assert.equal((await client.save(file, meta.id)).duplicate, true)
  assert.equal((await client.open(meta.id)).events.length, 1)
  await client.remove(meta.id)
  await assert.rejects(client.preview(file), /preview/)
  const root = '/projects/fixture/api/session-imports'
  assert.deepEqual(calls, [`GET ${root}`, `POST ${root}/preview`, `POST ${root}`, `GET ${root}/${meta.id}`, `DELETE ${root}/${meta.id}`, `POST ${root}/preview`])
})

test('source selection preserves original line endings and exact line references', () => {
  const raw = 'a\r\nsecond\r\nthird\n'
  assert.deepEqual(sourceSelection(raw, 45, 2, 11), { excerpt: 'second\r\nth', lines: [46, 47] })
  assert.deepEqual(sourceSelection(raw, 45, 2, 9), { excerpt: 'second\r\n', lines: [46] })
  assert.equal(sourceSelection('x\n'.repeat(51), 1, 0, 102), undefined)
  assert.equal(sourceSelection('x'.repeat(6001), 1, 0, 6001), undefined)
})
