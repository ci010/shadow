import { Hono } from 'hono'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AsrRouteChanged, remoteAsrRoute } from './remote.ts'
import type { AudioCppService } from './service.ts'
import { registerAudioStreamRoutes, type AudioStreamLifecycle } from './stream-routes.ts'

/** Project-owned ephemeral audio input. Never accepts caller-supplied filesystem paths. */
export function registerAudioRoutes(app: Hono, service: AudioCppService, temp: string, authorize: (request: Request) => boolean | Promise<boolean>, lifecycle: AudioStreamLifecycle = {}) {
  const shutdown = new AbortController()
  let pending: Promise<void> | undefined
  let closing: Promise<void> | undefined
  app.use('/api/audio/*', async (c, next) => {
    if (!await authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    return next()
  })
  const streams = registerAudioStreamRoutes(app, service, temp, () => !!pending, lifecycle)
  app.get('/api/audio/status', async c => {
    try {
      const status = await service.status()
      const route = status.routes.asr ?? 'local'
      const local = lifecycle.localInferenceAllowed !== false && status.status === 'available'
      const remote = route === 'remote' && status.remote.asr ? remoteAsrRoute(status.remote.asr) : undefined
      return c.json({
        asr: { route, ready: route === 'remote' ? !!remote : local && status.models.asr.status === 'path_accessible', ...remote },
        tts: { route: status.routes.tts ?? 'local', ready: status.routes.tts === 'remote' ? !!status.remote.tts : local && status.models.tts.status === 'path_accessible' },
      })
    } catch { return c.json({ error: 'Unable to read Project audio configuration.' }, 503) }
  })
  app.post('/api/audio/transcribe', async c => {
    // A legacy request never leaves Main; a reviewed remote request never runs locally.
    if (shutdown.signal.aborted) return c.json({ error: 'Project is closing.' }, 503)
    const token = c.req.header('X-Shadow-ASR-Route')
    if (!token && lifecycle.localInferenceAllowed === false) return c.json({ error: 'Local audio execution is disabled on this host.' }, 409)
    if (pending || streams.busy()) return c.json({ error: 'Audio transcription is busy.' }, 429)
    const signal = AbortSignal.any([c.req.raw.signal, shutdown.signal])
    const done = Promise.withResolvers<void>()
    pending = done.promise
    let directory: string | undefined
    try {
      const config = await service.read()
      if (config.routes?.asr === 'remote') {
        if (!token || !config.remoteAsr || remoteAsrRoute(config.remoteAsr).routeToken !== token) throw new AsrRouteChanged()
      } else if (token) throw new AsrRouteChanged()
      if (c.req.header('Content-Type') !== 'audio/wav') return c.json({ error: 'Expected WAV audio.' }, 415)
      const reader = c.req.raw.body?.getReader()
      if (!reader) return c.json({ error: 'Missing audio.' }, 400)
      const chunks: Uint8Array[] = []; let size = 0
      const cancel = () => { void reader.cancel(signal.reason).catch(() => {}) }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        signal.throwIfAborted()
        while (true) {
          const chunk = await reader.read()
          signal.throwIfAborted()
          if (chunk.done) break
          size += chunk.value.byteLength
          if (size > 10 * 1024 * 1024) { await reader.cancel(); return c.json({ error: 'Audio exceeds 10 MiB.' }, 413) }
          chunks.push(chunk.value)
        }
      } finally { signal.removeEventListener('abort', cancel); reader.releaseLock() }
      const wav = Buffer.concat(chunks)
      if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return c.json({ error: 'Invalid WAV audio.' }, 400)
      if (token) {
        const input = new File([wav], 'input.wav', { type: 'audio/wav' })
        const text = await service.transcribeRemoteWav(input, token, signal)
        signal.throwIfAborted()
        return c.json({ text })
      }
      await mkdir(temp, { recursive: true })
      directory = await mkdtemp(join(temp, 'composer-audio-'))
      const input = join(directory, 'input.wav')
      await writeFile(input, wav, { mode: 0o600, signal })
      signal.throwIfAborted()
      const text = await service.transcribe(input, signal, 'local')
      signal.throwIfAborted()
      return c.json({ text })
    } catch (error) {
      if (error instanceof AsrRouteChanged) return c.json({ error: error.message }, 409)
      return c.json({ error: `${token ? 'Remote' : 'Local'} transcription failed. Check Project audio settings.` }, 503)
    } finally {
      try { if (directory) await rm(directory, { recursive: true, force: true }) }
      finally { pending = undefined; done.resolve() }
    }
  })
  return {
    busy: () => !!pending || streams.busy(),
    close() {
      shutdown.abort()
      return closing ??= Promise.all([streams.close(), pending]).then(() => {})
    },
  }
}
