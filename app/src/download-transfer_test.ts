import assert from 'node:assert/strict'
import test from 'node:test'
import { createRenderer, defineComponent, h, nextTick, ref } from 'vue'
import { transfer, type DownloadJob, type DownloadSink } from './download-transfer.ts'
import { createDownloadManager, useFileDownload } from './composables/useFileDownload.ts'

const url = 'https://main.example/projects/p/api/media?chatId=a&path=test.zip&download=1'
const event = () => ({ button: 0, preventDefault() { this.defaultPrevented = true }, defaultPrevented: false }) as MouseEvent
const headers = { 'Content-Length': '6', 'Accept-Ranges': 'bytes', ETag: '"version-1"' }
for (const mode of ['resume', 'changed', 'wrong-range', 'wrong-tag', 'no-validator'] as const) {
  test(`interrupted transfer: ${mode}`, async () => {
    const job: DownloadJob = { id: 'test', status: 'queued', name: 'test', received: 0, speed: 0, startedAt: Date.now(), canReveal: false }
    const events: string[] = []
    const open = async (): Promise<DownloadSink> => ({
      async append(data) { events.push(Buffer.from(data).toString()) },
      async finish() { events.push('finish'); return 'saved' }, async cancel() { events.push('cancel') },
    })
    let count = 0
    const result = transfer(job, new AbortController().signal, async request => {
      if (!count++) return new Response('abc', { headers: { ...headers, ETag: mode === 'no-validator' ? 'W/"weak"' : headers.ETag } })
      if (mode === 'no-validator') assert.equal(request.has('range'), false)
      else {
        assert.equal(request.get('range'), 'bytes=3-')
        assert.equal(request.get('if-range'), headers.ETag)
      }
      if (mode === 'changed' || mode === 'no-validator') return new Response('UVWXYZ', { headers: { ...headers, ETag: '"version-2"' } })
      return new Response('def', { status: 206, headers: {
        'Content-Range': mode === 'wrong-range' ? 'bytes 1-3/6' : 'bytes 3-5/6',
        'Content-Length': '3', ETag: mode === 'wrong-tag' ? '"changed"' : headers.ETag,
      } })
    }, open, async () => {})
    if (mode.startsWith('wrong')) {
      await assert.rejects(result, /Invalid partial response/)
      assert.deepEqual(events, ['abc', 'cancel'])
    } else {
      await result
      assert.equal(job.received, 6)
      assert.deepEqual(events, mode === 'resume' ? ['abc', 'def', 'finish'] : ['abc', 'cancel', 'UVWXYZ', 'finish'])
    }
    assert.equal(count, 2)
  })
}

function desktop() {
  const writes: string[] = []
  const host = { location: new URL(url), shadowDownloads: {
    async begin() { return 'handle' }, async append(_id: string, data: Uint8Array) { writes.push(Buffer.from(data).toString()) },
    async finish() { writes.push('finish') }, async cancel() { writes.push('cancel') }, async reveal(id: string) { writes.push(id) },
  } } as unknown as Window
  return { host, writes }
}

test('view disposal retains a single authenticated transfer, remount observes progress and can reveal', async t => {
  const { host, writes } = desktop()
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original; Reflect.deleteProperty(globalThis, 'window') })
  Object.assign(globalThis, { window: host })
  let calls = 0
  let stream!: ReadableStreamDefaultController<Uint8Array>
  globalThis.fetch = async (input, init) => {
    calls++
    assert.equal(input, url)
    assert.equal(init?.credentials, 'same-origin')
    return new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(Buffer.from('abc')) } }), { headers })
  }
  const renderer = createRenderer<object, object>({
    createElement: () => ({}), createComment: () => ({}), createText: () => ({}), parentNode: () => null, nextSibling: () => null,
    insert() {}, remove() {}, setElementText() {}, setText() {}, patchProp() {},
  })
  const visible = ref(true)
  const managers: ReturnType<typeof useFileDownload>[] = []
  const view = defineComponent({ setup() { managers.push(useFileDownload()); return () => h('div') } })
  const app = renderer.createApp({ render: () => visible.value ? h(view) : null })
  app.mount({})
  const first = managers[0]!
  const result = first.download(event(), url, 'test.zip')
  visible.value = false
  await nextTick()
  await new Promise(resolve => setImmediate(resolve))
  visible.value = true
  await nextTick()
  const current = managers[1]!
  assert.equal(current.job(url)?.received, 3)
  await current.download(event(), url, 'test.zip')
  assert.equal(calls, 1)
  stream.enqueue(Buffer.from('def')); stream.close()
  await result
  assert.equal(current.jobs[0]?.status, 'saved')
  await current.reveal(current.jobs[0]!.id)
  assert.deepEqual(writes, ['abc', 'def', 'finish', 'handle'])
  current.clearFinished()
  assert.equal(current.jobs.length, 0)
  app.unmount()
})

test('three slots, cancel queued and active, retry HTTP error, leave external links alone', async t => {
  const { host, writes } = desktop()
  const manager = createDownloadManager(host, url, null, null)
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original; manager.dispose() })
  let count = 0
  globalThis.fetch = async (_, init) => {
    count++
    if (count === 4) return new Response('not found', { status: 404 })
    if (count === 5) return new Response('ok')
    return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
  }
  const click = event()
  await manager.download(click, 'https://external.example/api/media', 'other')
  assert.equal(click.defaultPrevented, false)
  const all = Array.from({ length: 5 }, (_, i) => manager.download(event(), url + '&n=' + i, String(i)))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(count, 3)
  const [queued, next, ...running] = manager.jobs
  manager.cancel(queued!.id)
  for (const job of running) manager.cancel(job.id)
  await Promise.all(all)
  assert.equal(queued!.status, 'cancelled')
  assert.match(next!.error!, /404/)
  await manager.retry(next!.id)
  assert.deepEqual(writes, ['ok', 'finish'])
})

test('Web save picker streams raw files to the chosen handle and closes only after EOF', async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const events: string[] = []
  const host = {
    location: new URL(url), navigator: { userActivation: { isActive: true }, userAgent: 'Browser' },
    async showSaveFilePicker({ suggestedName }: { suggestedName: string }) {
      events.push(suggestedName)
      return { async createWritable() { return {
        async write(bytes: Uint8Array) { events.push(Buffer.from(bytes).toString()) },
        async close() { events.push('close') }, async abort() { events.push('abort') },
      } } }
    },
  } as unknown as Window
  const manager = createDownloadManager(host, url, null, null)
  const raw = 'https://main.example/projects/p/api/folders/f/raw?path=test.apk'
  globalThis.fetch = async input => { events.push(String(input)); return new Response('app data') }
  const ready = manager.download(event(), raw, 'test.apk')
  assert.deepEqual(events, ['test.apk'])
  await ready
  assert.equal(manager.job(raw)?.status, 'saved')
  assert.deepEqual(events, ['test.apk', raw + '&download=1', 'app data', 'close'])
})
