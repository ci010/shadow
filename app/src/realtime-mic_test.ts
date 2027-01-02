import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as settle } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { realtimeRoute, startRealtimeMic } from './realtime-mic.ts'

test('only ready local and canonical loopback ASR origins are eligible', () => {
  const tts = { ready: false, route: 'local' } as const
  const local = { ready: true, route: 'local' } as const
  const remote = { ready: true, route: 'remote', target: 'http://localhost:1234', model: 'example', routeToken: 'a-b_c' } as const
  assert.deepEqual(realtimeRoute({ asr: local, tts }), { target: 'Project', model: 'Local transcription' })
  for (const target of [remote.target, 'https://127.0.0.1', 'http://[::1]']) {
    assert.deepEqual(realtimeRoute({ asr: { ...remote, target }, tts }), { target, model: remote.model, routeToken: remote.routeToken })
  }
  for (const target of ['http://localhost.evil', 'http://user@localhost', 'http://localhost/x', 'http://127.1', 'ftp://localhost', 'invalid']) {
    assert.equal(realtimeRoute({ asr: { ...remote, target }, tts }), undefined)
  }
  for (const asr of [{ ...local, ready: false }, { ...remote, ready: false }, { ...remote, model: ' ' }, { ...remote, routeToken: '' }]) {
    assert.equal(realtimeRoute({ asr, tts }), undefined)
  }
})

function fixture(t: TestContext) {
  const controller = new AbortController()
  const stats = { reservations: 0, opened: 0, stopped: 0, closed: 0, turn: null as string | null }
  const track = Object.assign(new EventTarget(), { stop() { stats.stopped++ } })
  const node = { connect() {}, disconnect() {} }
  const processor = { ...node, onaudioprocess: null as ((event: unknown) => void) | null }
  class Context {
    sampleRate = 16000
    async resume() { stats.reservations++ }
    async close() { stats.closed++ }
    createMediaStreamSource() { return node }
    createScriptProcessor() { return processor }
    createGain() { return { ...node, gain: {} } }
  }
  function install(key: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key) })
  }
  install('window', { AudioContext: Context }); install('AudioContext', Context)
  install('navigator', { mediaDevices: { async getUserMedia() {
    stats.opened++; return { getTracks: () => [track], getAudioTracks: () => [track] }
  } } })
  const uploads: { init: RequestInit; resolve(response: Response): void }[] = []
  install('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/libfvad.wasm')) return new Response(readFileSync(new URL('./libfvad.wasm', import.meta.url)))
    assert.equal(url.href, 'https://example.test/projects/a/api/audio/transcribe')
    assert.equal(init.redirect, 'error')
    assert.ok(init.body instanceof Blob && init.body.size > 44)
    return new Promise<Response>(resolve => uploads.push({ init, resolve }))
  })
  t.after(() => controller.abort())
  const texts: [string, string | null][] = [], levels: number[] = [], errors: Error[] = []
  const start = (routeToken?: string) => startRealtimeMic({
    apiBase: 'https://example.test/projects/a', signal: controller.signal, routeToken,
    onLevel: n => levels.push(n), getTurn: () => stats.turn,
    onText: (text, turn) => texts.push([text, turn]), onError: error => errors.push(error),
  })
  function speak() {
    const samples = Float32Array.from({ length: 16000 }, (_, i) => .2 * Math.sin(i * (.07 + .03 * Math.sin(i / 2000))))
    for (const block of [samples, new Float32Array(16000)]) processor.onaudioprocess!({ inputBuffer: { getChannelData: () => block } })
  }
  return { stats, start, controller, uploads, speak, track, texts, levels, errors }
}

test('gesture reserves immediately, VAD captures turn before serial ASR, abort discards late results', async t => {
  const f = fixture(t)
  const ready = f.start('approved')
  assert.equal(f.stats.reservations, 1)
  await ready; assert.equal(f.stats.opened, 1)
  f.speak(); f.stats.turn = 'second'; f.speak(); f.stats.turn = 'third'; await settle()
  assert.ok(f.levels.some(value => value > 0))
  assert.equal(f.uploads.length, 1)
  const original = '  Hello，世界！\n  第二行: OK?  \n'
  f.uploads[0].resolve(Response.json({ text: original })); await settle()
  assert.equal(f.uploads.length, 2)
  for (const upload of f.uploads) assert.equal(new Headers(upload.init.headers).get('X-Shadow-ASR-Route'), 'approved')
  f.uploads[1].resolve(Response.json({ text: ' stop ' })); await settle()
  assert.deepEqual(f.texts, [[original, null], [' stop ', 'second']])
  f.speak(); await settle(); f.controller.abort()
  assert.equal(f.uploads[2].init.signal?.aborted, true)
  f.uploads[2].resolve(Response.json({ text: 'late' })); await settle()
  assert.equal(f.texts.length, 2); assert.equal(f.stats.stopped, 1); assert.equal(f.errors.length, 0)
})

test('empty, whitespace and punctuation-only ASR responses are ignored', async t => {
  const f = fixture(t)
  await f.start()
  for (const text of ['', ' \n\t ', ' 。！？\n... ']) {
    f.speak(); await settle()
    f.uploads.at(-1)!.resolve(Response.json({ text })); await settle()
  }
  assert.equal(f.uploads.length, 3); assert.deepEqual(f.texts, []); assert.deepEqual(f.errors, [])
})

test('failed route stops capture without retrying locally', async t => {
  const f = fixture(t)
  await assert.rejects(f.start(''))
  assert.equal(f.stats.reservations, 0)
  await f.start('approved'); f.speak(); f.speak(); await settle()
  f.uploads[0].resolve(Response.json({ error: 'changed' }, { status: 409 })); await settle()
  assert.equal(f.errors[0].message, 'changed'); assert.equal(f.stats.stopped, 1); assert.equal(f.uploads.length, 1)
})

test('backpressure aborts local transcription and drops queued segments', async t => {
  const f = fixture(t)
  await f.start(); f.speak(); await settle()
  assert.equal(new Headers(f.uploads[0].init.headers).has('X-Shadow-ASR-Route'), false)
  f.speak(); f.speak(); f.speak()
  assert.match(f.errors[0].message, /fell behind/); assert.equal(f.stats.stopped, 1)
  f.uploads[0].resolve(Response.json({ text: 'late' })); await settle()
  assert.equal(f.uploads.length, 1); assert.deepEqual(f.texts, [])
})

test('interruption closes capture and never reacquires', async t => {
  const f = fixture(t)
  await f.start(); f.track.dispatchEvent(new Event('ended')); await settle()
  assert.equal(f.stats.stopped, 1); assert.equal(f.stats.opened, 1); assert.equal(f.errors.length, 1)
})

test('abort while loading VAD releases reservation without opening microphone', async t => {
  const f = fixture(t)
  const ready = f.start(); f.controller.abort()
  await assert.rejects(ready, { name: 'AbortError' })
  assert.equal(f.stats.closed, 1); assert.equal(f.stats.opened, 0); assert.equal(f.errors.length, 0)
})
