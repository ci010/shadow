import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { registerAudioRoutes } from './routes.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { withTempWorkspace } from '../testing/workspace.ts'
import { AudioCppService } from './service.ts'
import { RemoteAudio } from './remote.ts'
import { pcm16Wav } from './pcm.ts'

test('Project audio endpoint authenticates, redacts status, rejects remote route and cleans input', async () => {
  const root = await mkdtemp(join(process.cwd(), '.audio-route-test-'))
  let route: 'local' | 'remote' = 'local', called = false
  const service = {
    status: async () => ({ routes: { asr: route }, status: 'available', models: { asr: { status: 'path_accessible', path: 'private' }, tts: { status: 'not_configured' } }, remote: { asr: null, tts: null } }),
    read: async () => ({ routes: { asr: route } }),
    transcribe: async (path: string, _signal: AbortSignal, expected: string) => { called = true; assert.equal(expected, 'local'); assert.equal((await readFile(path)).toString('ascii', 0, 4), 'RIFF'); return '你好' },
  } as unknown as AudioCppService
  const app = new Hono()
  registerAudioRoutes(app, service, root, request => request.headers.get('Authorization') === 'Bearer test')
  const headers = { Authorization: 'Bearer test', 'Content-Type': 'audio/wav' }
  try {
    assert.equal((await app.request('/api/audio/status')).status, 401)
    const status = await (await app.request('/api/audio/status', { headers })).json()
    assert.deepEqual(status, { asr: { route: 'local', ready: true }, tts: { route: 'local', ready: false } })
    const body = new Uint8Array(pcm16Wav(Buffer.from([0, 0, 0, 64])))
    assert.deepEqual(await (await app.request('/api/audio/transcribe', { method: 'POST', headers, body })).json(), { text: '你好' })
    assert.ok(called); assert.deepEqual(await readdir(root), [])
    called = false; route = 'remote'
    assert.equal((await app.request('/api/audio/transcribe', { method: 'POST', headers, body })).status, 409)
    assert.equal(called, false)
    route = 'local'
    assert.equal((await app.request('/api/audio/transcribe', { method: 'POST', headers: { ...headers, 'X-Shadow-ASR-Route': 'old' }, body })).status, 409)
    assert.equal(called, false)
    const restricted = new Hono()
    registerAudioRoutes(restricted, service, root, () => true, { localInferenceAllowed: false })
    assert.equal((await restricted.request('/api/audio/transcribe', { method: 'POST', headers, body })).status, 409)
    assert.equal(called, false)
    assert.equal((await app.request('/api/audio/transcribe', { method: 'POST', headers, body: 'not wav' })).status, 400)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('composer posts only a reviewed whole WAV to the configured API, even on a coordinator', { timeout: 15000 }, async t => {
  const calls: { path?: string; method?: string; auth?: string; payload: Response }[] = []
  let started = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>()
  let mode = 'ok'
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const part of req) chunks.push(part)
    calls.push({ path: req.url, method: req.method, auth: req.headers.authorization,
      payload: new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] ?? '' } }) })
    if (mode === 'wait') {
      res.on('close', () => closed.resolve())
      started.resolve()
    } else if (mode === 'redirect') res.writeHead(307, { Location: '/other' }).end()
    else if (mode === 'error') res.writeHead(401).end('sensitive diagnostic')
    else res.end(JSON.stringify({ text: '你好，世界', extra: 'private' }))
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close(); server.closeAllConnections() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const config = { baseUrl: `${origin}/private/v1`, model: 'asr-1', apiKeyEnv: 'AUDIO_TEST_KEY' }
  await withTempWorkspace(async workspace => {
    let local = 0
    const service = new AudioCppService(workspace, async () => { local++; throw new Error('unexpected CLI') }, undefined,
      new RemoteAudio(fetch, { AUDIO_TEST_KEY: 'fixture-key' }))
    service.binary = async () => { throw new Error('no local CLI') }
    await service.configureRemote('asr', config)
    const app = new Hono()
    const routes = registerAudioRoutes(app, service, workspace, req => req.headers.get('Authorization') === 'Bearer client', { localInferenceAllowed: false })
    t.after(() => routes.close())
    const headers = { Authorization: 'Bearer client', 'Content-Type': 'audio/wav' }
    const status = async () => (await (await app.request('/api/audio/status', { headers })).json() as { asr: { routeToken: string } }).asr
    const asr = await status(), token = asr.routeToken
    assert.match(token, /^[\w-]{43}$/)
    assert.deepEqual(asr, { route: 'remote', ready: true, target: origin, model: config.model, routeToken: token })
    const body = new Uint8Array(pcm16Wav(Buffer.from([0, 0, 1, 64])))
    const post = (route?: string, signal?: AbortSignal) => app.request('/api/audio/transcribe', { method: 'POST', body, signal,
      headers: route ? { ...headers, 'X-Shadow-ASR-Route': route } : headers })
    assert.equal((await app.request('/api/audio/transcribe', { method: 'POST', body, headers: { 'X-Shadow-ASR-Route': token } })).status, 401)
    assert.equal((await post()).status, 409)
    assert.equal((await post('incorrect')).status, 409)
    assert.equal(calls.length, 0)
    assert.deepEqual(await (await post(token)).json(), { text: '你好，世界' })
    assert.equal(calls.length, 1)
    const request = calls[0]
    assert.equal(request.path, '/private/v1/audio/transcriptions')
    assert.equal(request.method, 'POST')
    assert.equal(request.auth, 'Bearer fixture-key')
    const form = await request.payload.formData()
    assert.equal(form.get('model'), config.model)
    const file = form.get('file')
    assert.ok(file instanceof File)
    assert.equal(file.type, 'audio/wav')
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), body)
    for (mode of ['error', 'redirect']) {
      const failed = await post(token)
      assert.equal(failed.status, 503)
      assert.deepEqual(await failed.json(), { error: 'Remote transcription failed. Check Project audio settings.' })
    }
    assert.equal(calls.length, 3)
    mode = 'wait'
    const abort = new AbortController()
    const active = post(token, abort.signal)
    await started.promise
    assert.equal((await post(token)).status, 429)
    abort.abort()
    assert.equal((await active).status, 503)
    await closed.promise
    mode = 'ok'
    // Change only the hidden path after ingress validation but before dispatch.
    const dispatch = service.transcribeRemoteWav.bind(service)
    service.transcribeRemoteWav = async (...args) => {
      await service.configureRemote('asr', { ...config, baseUrl: `${origin}/other` })
      return dispatch(...args)
    }
    assert.equal((await post(token)).status, 409)
    assert.notEqual((await status()).routeToken, token)
    assert.equal((await post(token)).status, 409)
    assert.equal(calls.length, 4)
    service.transcribeRemoteWav = dispatch
    const current = (await status()).routeToken
    started = Promise.withResolvers<void>()
    closed = Promise.withResolvers<void>()
    mode = 'wait'
    const inFlight = post(current)
    await started.promise
    await routes.close()
    assert.equal((await inFlight).status, 503)
    await closed.promise
    mode = 'ok'
    assert.equal((await post(current)).status, 503)
    assert.equal(calls.length, 5)
    assert.equal(local, 0)
  })
})

test('Project close aborts whole-clip local ASR and waits for temporary file cleanup', { timeout: 5000 }, async () => {
  await withTempWorkspace(async workspace => {
    const started = Promise.withResolvers<AbortSignal>()
    const service = new AudioCppService(workspace)
    service.transcribe = async (_path, signal) => {
      assert.ok(signal)
      started.resolve(signal)
      await once(signal, 'abort')
      throw signal.reason
    }
    const app = new Hono()
    const temp = join(workspace, 'audio-temp')
    const routes = registerAudioRoutes(app, service, temp, () => true)
    const post = () => app.request('/api/audio/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(pcm16Wav(Buffer.from([0, 1]))) })
    const active = post()
    const signal = await started.promise
    await routes.close()
    assert.ok(signal.aborted)
    assert.deepEqual(await readdir(temp), [])
    assert.equal((await active).status, 503)
    assert.equal((await post()).status, 503)
  })
})
