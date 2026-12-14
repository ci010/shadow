import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boundedJson, emitDelta, sseEvents, streamRequested, withStreamObserver } from './streaming.ts'
import { measureLogicalRequest, measureProviderAttempt, observeResponseMode, requestMeter } from './request-meter.ts'

test('stream reader handles split utf8, comments, CR, LF, and CRLF, retaining multi-line data', async () => {
  const bytes = new TextEncoder().encode(': hello\r\nevent: step\rdata: 你好\r\ndata:  2\n\ndata: [DONE]\r\r')
  const stream = new ReadableStream({ start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close() } })
  assert.deepEqual(await Array.fromAsync(sseEvents(new Response(stream))), [
    { event: 'step', data: '你好\n 2' }, { event: undefined, data: '[DONE]' },
  ])
  await assert.rejects(Array.fromAsync(sseEvents(new Response('data: incomplete\n'))), /Incomplete/)
  await assert.rejects(Array.fromAsync(sseEvents(new Response('data:' + 'x'.repeat(4 * 1024 * 1024)))), /limit/)
  await assert.rejects(boundedJson(new Response('private raw body')), error => !String(error).includes('private'))
})

test('abort while reading and early termination both cancel upstream', async () => {
  const controller = new AbortController()
  let cancelled = 0
  const reader = () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: first\n\n')) }, cancel() { cancelled++ },
  }))
  for await (const _ of sseEvents(reader())) break
  assert.equal(cancelled, 1)
  const pending = Array.fromAsync(sseEvents(reader(), controller.signal))
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, 2)
})

test('concurrent observers and meters are isolated; observers cannot fail an attempt or extend its lifetime', async () => {
  assert.equal(streamRequested(), false)
  const late = Promise.withResolvers<void>()
  const work = ['one', 'two'].map(async name => {
    const meter = requestMeter()
    const seen: string[] = []
    let lateWork: Promise<void> | undefined
    await withStreamObserver(event => {
      if (event.type === 'text') seen.push(event.text)
      throw new Error('display failed')
    }, () => measureLogicalRequest(meter, () => measureProviderAttempt(async () => {
      assert.equal(streamRequested(), true)
      observeResponseMode('stream')
      await Promise.resolve()
      emitDelta({ type: 'text', text: name })
      emitDelta({ type: 'text', text: '!' })
      emitDelta({ type: 'tool', index: 0, name: 'read' })
      lateWork = late.promise.then(() => { emitDelta({ type: 'text', text: 'late' }) })
    })))
    assert.equal(meter.attempts.length, 1)
    const a = meter.attempts[0]
    assert.equal(a.outcome, 'success')
    assert.ok(a.headersMs! <= a.firstTextMs! && a.firstTextMs! <= a.firstToolMs!)
    assert.ok(a.maxTextGapMs! >= 0 && a.generationMs! >= a.maxTextGapMs!)
    late.resolve()
    await lateWork
    assert.deepEqual(seen, [name, '!'])
  })
  await Promise.all(work)
})
