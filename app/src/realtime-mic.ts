import { apiUrl } from './api-url.ts'
import { prepareMicrophone, recognizedTranscript, recordMicrophone, type AudioStatus } from './audio-input.ts'
import { loadDetector, SpeechSegments } from './audio-vad.ts'
import { t } from './i18n.ts'

type Route = { target: string; model: string; routeToken?: string }

export function realtimeRoute(status: AudioStatus): Route | undefined {
  const asr = status?.asr
  if (asr?.ready !== true) return
  if (asr.route === 'local') return { target: 'Project', model: t('Local transcription') }
  const { target, model, routeToken } = asr
  if (asr.route !== 'remote' || typeof target !== 'string' || typeof model !== 'string' || !model.trim()
    || typeof routeToken !== 'string' || !/^[\w-]+$/.test(routeToken)) return
  try {
    const url = new URL(target)
    if (url.origin === target && ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return { target, model, routeToken }
  } catch { return }
}

interface MicOptions {
  apiBase: string
  signal: AbortSignal
  routeToken?: string
  onLevel(value: number): void
  onText(text: string, turn: string | null): void
  getTurn(): string | null
  onError(error: Error): void
}

/** Call synchronously from the trusted start/confirmation click. The caller owns focus and consent. */
export async function startRealtimeMic(options: MicOptions): Promise<void> {
  const { apiBase, routeToken } = options
  options.signal.throwIfAborted()
  const endpoint = apiUrl(apiBase, '/api/audio/transcribe')
  const headers: Record<string, string> = { 'Content-Type': 'audio/wav' }
  // Pin every upload to the approved route; absence means Project-local only.
  if (routeToken !== undefined) {
    if (typeof routeToken !== 'string' || !/^[\w-]+$/.test(routeToken)) throw new Error(t('Transcription failed.'))
    headers['X-Shadow-ASR-Route'] = routeToken
  }
  const prepared = prepareMicrophone()
  const controller = new AbortController()
  const signal = AbortSignal.any([options.signal, controller.signal])
  let started = false
  const fail = (cause: unknown) => {
    if (signal.aborted) return
    const error = cause instanceof Error ? cause : new Error(String(cause))
    controller.abort(error)
    if (started) options.onError(error)
  }
  const interrupted = () => fail(new Error(t('Microphone unavailable. Check access and start Realtime Agent again.')))
  let tail = Promise.resolve(), pending = 0
  function submit(wav: Blob) {
    if (signal.aborted) return
    if (++pending > 3) throw new Error(t('Transcription fell behind. Realtime Agent stopped.'))
    const turn = options.getTurn()
    tail = tail.then(async () => {
      if (signal.aborted) return
      const response = await fetch(endpoint, { method: 'POST', headers, body: wav, signal, redirect: 'error' })
      const value = await response.json()
      if (!response.ok) throw new Error(value?.error || t('Transcription failed.'))
      if (typeof value?.text !== 'string') throw new Error(t('Invalid transcription response.'))
      pending--
      if (!signal.aborted && recognizedTranscript(value.text)) options.onText(value.text, turn)
    }).catch(fail)
  }
  // Permission dialogs may outlive the page. recordMicrophone also releases late tracks.
  const timeout = setTimeout(interrupted, 60_000)
  let rejectStart!: (reason: unknown) => void
  const aborted = new Promise<never>((_, reject) => { rejectStart = reject })
  const cancelStart = () => { prepared.cancel(); rejectStart(signal.reason) }
  signal.addEventListener('abort', cancelStart, { once: true })
  try {
    const detect = await Promise.race([loadDetector(signal), aborted])
    signal.throwIfAborted()
    const segments = new SpeechSegments(detect, submit, 'realtime')
    await Promise.race([recordMicrophone(signal, {
      streamOnly: true, onInterrupted: interrupted, onLevel: options.onLevel,
      onSamples(samples, rate) {
        if (signal.aborted) return
        try { segments.push(samples, rate) } catch (error) { fail(error) }
      },
    }, prepared), aborted])
    signal.throwIfAborted()
    started = true
  } catch (error) {
    controller.abort(error)
    throw error
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancelStart)
  }
}
