import assert from 'node:assert/strict'
import test from 'node:test'
import { standardPhotoCandidate } from './chat-photo.ts'
import { uploadChatAttachments } from './chat-attachments.ts'

test('only sizeable JPEGs are candidates; keep screenshots, scans, animation and transparent images', () => {
  const bytes = new Uint8Array(600_000)
  for (const name of ['SCREENSHOT-1.jpg', 'Screen Shot 2.jpg', '截屏.jpeg', 'scan.jpg', 'document.jpeg', 'logo.png', 'a.gif', 'a.webp', 'a.heic']) {
    assert.equal(standardPhotoCandidate(new File([bytes], name)), false, name)
  }
  assert.equal(standardPhotoCandidate(new File([bytes], 'a.jpg', { type: 'image/gif' })), false)
  assert.equal(standardPhotoCandidate(new File(['small'], 'a.jpg')), false)
  assert.equal(standardPhotoCandidate(new File([bytes], 'IMG_0023.JPG')), true)
})

const files = Array.from({ length: 5 }, (_, i) => ({
  key: String(i), kind: 'file' as const, file: new File(['contents'], i + '.txt'),
}))

test('two workers report completed uploads and preserve draft order despite a late first response', async () => {
  let active = 0, peak = 0
  const progress: number[] = []
  const first = Promise.withResolvers<void>()
  const result = await uploadChatAttachments('http://fixture', 'chat', files, new AbortController().signal, async (_, init) => {
    const name = ((init!.body as FormData).get('file') as File).name
    peak = Math.max(++active, peak)
    if (name === '0.txt') await first.promise
    if (name === '4.txt') first.resolve()
    active--
    return Response.json({ path: name })
  }, undefined, { progress: n => progress.push(n) })
  assert.equal(peak, 2)
  assert.deepEqual(progress, [1,2,3,4,5])
  assert.deepEqual(result.map(file => file.path), files.map(file => file.file.name))
})

test('cancelling a batch stops queued files even when the adapter returns a late success', async () => {
  const controller = new AbortController()
  let started = 0
  await assert.rejects(uploadChatAttachments('http://fixture', 'chat', files, controller.signal, async () => {
    if (++started === 2) controller.abort()
    return Response.json({ path: 'late' })
  }, undefined, { progress: () => assert.fail('late response') }), { name: 'AbortError' })
  assert.equal(started, 2)
})
