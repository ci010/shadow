import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { clearHistoryImages, loadHistoryImage } from './history-image.ts'
import { attachmentKind, attachmentName } from './message-attachments.ts'
import { buildMediaUrl } from './media-url.ts'
import { toolImages } from './tool-images.ts'
import { createMobileFetch } from './mobile-client.ts'

const scope = { apiBase: 'https://app.example/projects/p', sessionId: 'web:chat+1' }
const digest = 'ab'.repeat(32)
const source = `shadow-image:${digest}:0`
const signal = new AbortController().signal
const response = () => new Response('synthetic', { headers: { 'Content-Type': 'image/png' } })
afterEach(clearHistoryImages)

test('history attachments and tool output recognize only canonical references; scheme never becomes a path', async () => {
  assert.equal(attachmentKind(source), 'image')
  assert.equal(attachmentName(source), 'Image')
  const inputs = [source, source + '1', source.toUpperCase(), source + '?x', source + '\n', 'shadow-image:bad.png']
  for (const value of inputs) assert.equal(buildMediaUrl(scope.apiBase, scope.sessionId, value), null)
  assert.deepEqual(toolImages(inputs.map(url => ({ type: 'image_url', image_url: { url } }))), [source])
  for (const invalid of inputs.slice(1)) await assert.rejects(loadHistoryImage(scope, invalid, 'thumb', signal), TypeError)
})

test('mobile fetch retains project, logical session and segment across relay and separates variants and sessions', async t => {
  const seen: string[] = []
  t.mock.method(globalThis, 'fetch', createMobileFetch({
    credentials: () => ({ version: 2, expiresAt: null, origin: 'http://127.0.0.1:3333', appOrigin: 'https://app.example', accessToken: 'synthetic' }),
    webviewOrigin: 'https://local.example', signal: () => signal, unauthorized: () => assert.fail(),
    fetch: async request => {
      assert.ok(request instanceof Request)
      assert.equal(request.headers.get('authorization'), 'Bearer synthetic')
      seen.push(request.url)
      return response()
    },
  }))
  for (const variant of ['thumb', 'preview', 'original', 'thumb'] as const) await loadHistoryImage(scope, source, variant, signal)
  assert.deepEqual(seen, ['thumb', 'preview', 'original'].map(v =>
    `http://127.0.0.1:3333/projects/p/api/media?sessionId=web%3Achat%2B1&imageId=${digest}&segment=0&variant=${v}`))
  await loadHistoryImage({ ...scope, sessionId: 'web:other' }, source, 'thumb', signal)
  clearHistoryImages()
  await loadHistoryImage(scope, source, 'thumb', signal)
  assert.equal(seen.length, 5)
})

test('coalescing, cancellation, queue priority, disconnect and late responses', async t => {
  const pending: { url: string; signal: AbortSignal; finish: () => void }[] = []
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => new Promise(resolve => {
    pending.push({ url, signal: init.signal!, finish: () => resolve(response()) })
  }))
  const first = new AbortController()
  const cancelled = loadHistoryImage(scope, source, 'thumb', first.signal)
  const shared = loadHistoryImage(scope, source, 'thumb', signal)
  first.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(pending.length, 1)
  assert.equal(pending[0].signal.aborted, false)
  const rest = [1, 2, 3, 4, 5].map(i => loadHistoryImage(scope, `shadow-image:${digest}:${i}`, 'thumb', signal))
  rest.push(loadHistoryImage(scope, source, 'original', signal))
  assert.equal(pending.length, 4)
  pending[0].finish()
  await shared
  assert.equal(pending.length, 5)
  assert.match(pending[4].url, /variant=original$/)
  clearHistoryImages()
  for (const job of pending.slice(1)) { assert.ok(job.signal.aborted); job.finish() }
  for (const item of rest) await assert.rejects(item, { name: 'AbortError' })
  const retry = loadHistoryImage(scope, source, 'original', signal)
  assert.equal(pending.length, 6)
  pending[5].finish()
  await retry
})

test('bounded LRU evicts older thumbnails and failed responses do not stick', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response('denied', { status: 403 }) : response())
  await assert.rejects(loadHistoryImage(scope, source, 'thumb', signal), /403/)
  for (let i = 0; i < 97; i++) await loadHistoryImage(scope, `shadow-image:${digest}:${i}`, 'thumb', signal)
  await loadHistoryImage(scope, source, 'thumb', signal)
  assert.equal(calls, 99)
})

test('byte limit prevents a large original from evicting the entire thumbnail cache', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls++
    return url.endsWith('original')
      ? new Response(new Uint8Array(16 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'image/jpeg' } }) : response()
  })
  for (const variant of ['thumb', 'original', 'thumb', 'original'] as const) {
    const blob = await loadHistoryImage(scope, source, variant, signal)
    if (variant === 'original') assert.equal(blob.size, 16 * 1024 * 1024 + 1)
  }
  assert.equal(calls, 3)
})
