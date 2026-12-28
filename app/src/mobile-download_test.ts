import assert from 'node:assert/strict'
import test from 'node:test'
import { androidSink, type AndroidDownload } from './mobile-download.ts'
import { transfer, type DownloadJob } from './download-transfer.ts'

function saveAndroidDownload(bridge: AndroidDownload, response: Response, name: string, signal: AbortSignal) {
  const job: DownloadJob = { id: 'android', name, status: 'queued', received: 0, speed: 0, startedAt: Date.now(), canReveal: false }
  return transfer(job, signal, async () => response, mime => androidSink(bridge, name, mime, signal))
}

function sink() {
  const bytes: Buffer[] = []
  const events: string[] = []
  const bridge: AndroidDownload = {
    async begin(input) {
      assert.deepEqual(input, { name: 'photo.jpg', mime: 'image/jpeg' })
      events.push('begin'); return { id: 'test' }
    },
    async append({ id, data }) {
      assert.equal(id, 'test')
      const chunk = Buffer.from(data, 'base64')
      assert.ok(chunk.length <= 192 * 1024)
      bytes.push(chunk); events.push('append')
    },
    async finish() { events.push('finish') },
    async cancel() { events.push('cancel') },
  }
  return { bridge, bytes, events }
}
const image = () => new Response(Uint8Array.from({ length: 512 * 1024 + 5 }, (_, i) => i % 256), { headers: { 'Content-Type': 'image/jpeg; charset=binary' } })

test('Android downloads write ordered, bounded byte chunks without URLs or credentials', async () => {
  const { bridge, bytes, events } = sink()
  await saveAndroidDownload(bridge, image(), 'photos/photo.jpg', new AbortController().signal)
  assert.equal(events.at(-1), 'finish')
  assert.ok(bytes.length >= 3)
  assert.deepEqual(Buffer.concat(bytes), Buffer.from(await image().arrayBuffer()))
})

for (const mode of ['abort', 'disk', 'network'] as const) test(`Android download cleans up after ${mode}`, async () => {
  const { bridge, events } = sink()
  const controller = new AbortController()
  const res = mode === 'network' ? new Response(new ReadableStream({ start(c) { c.error(new Error('offline')) } }),
    { headers: { 'content-type': 'image/jpeg' } }) : image()
  bridge.append = async () => {
    if (mode === 'disk') throw new Error('no space')
    controller.abort()
  }
  await assert.rejects(saveAndroidDownload(bridge, res, 'photo.jpg', controller.signal))
  assert.deepEqual(events, ['begin', 'cancel'])
})
