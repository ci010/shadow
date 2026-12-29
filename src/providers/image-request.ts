import { getGlobalDispatcher } from 'undici'
import { imageFromBytes, MAX_IMAGE_BYTES } from '../utils/image-input.ts'
import { ToolOutcomeUnknownError } from '../tools/tool.ts'

const IDLE_MS = 15 * 60_000
const MAX_BASE64 = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const MAX_RESPONSE_BYTES = MAX_BASE64 + 64 * 1024

type Provider = 'Copilot' | 'OpenRouter'
class ImageFailure extends Error {}

export interface ImageUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

function reportUsage(raw: unknown, onUsage?: (usage: ImageUsage) => void) {
  if (!onUsage || !raw || typeof raw !== 'object') return
  const fields = raw as Record<string, unknown>
  const usage: ImageUsage = {}
  function add(key: keyof ImageUsage, value: unknown) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) usage[key] = value
  }
  add('inputTokens', fields.input_tokens ?? fields.prompt_tokens)
  add('outputTokens', fields.output_tokens ?? fields.completion_tokens)
  add('totalTokens', fields.total_tokens)
  if (Object.keys(usage).length) {
    try { onUsage(usage) } catch { /* Accounting must not discard a paid image. */ }
  }
}

function decodeImage(text: string, provider: Provider, onUsage?: (usage: ImageUsage) => void) {
  let result: { data?: { b64_json?: unknown; media_type?: unknown }[]; output_format?: unknown; usage?: unknown } | null
  try { result = JSON.parse(text) } catch { throw new ImageFailure('invalid_json') }
  reportUsage(result?.usage, onUsage)
  const image = Array.isArray(result?.data) && result.data.length === 1 ? result.data[0] : undefined
  const encoded = image?.b64_json
  if (typeof encoded !== 'string' || !encoded || (image?.media_type !== undefined && typeof image.media_type !== 'string')) {
    throw new ImageFailure('invalid_response_shape')
  }
  if (encoded.length > MAX_BASE64) throw new ImageFailure('image_too_large')
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) throw new ImageFailure('invalid_base64')
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageFailure('image_too_large')
  const mime = typeof image?.media_type === 'string' ? image.media_type
    : provider === 'Copilot' && typeof result?.output_format === 'string' ? `image/${result.output_format}` : undefined
  try { return imageFromBytes(bytes, mime).part } catch (error) {
    throw new ImageFailure(error instanceof RangeError ? 'image_limits' : 'invalid_image')
  }
}

/** One paid POST. Only progress resets the watchdog; never retry or follow returned URLs. */
export async function requestImage(provider: Provider, url: string, headers: Record<string, string>, body: string | FormData,
  signal: AbortSignal, send: typeof fetch, onUsage?: (usage: ImageUsage) => void) {
  signal.throwIfAborted()
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const idle = new AbortController()
  const requestSignal = AbortSignal.any([signal, idle.signal])
  let timer: NodeJS.Timeout | undefined
  function progress() {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(), IDLE_MS).unref()
  }
  progress()
  let status: number | undefined
  let headersMs: number | undefined
  let responseBytes = 0
  let stage = 'headers'
  let outcome = 'success'
  try {
    // Keep the application dispatcher (including proxy routing), but don't let
    // Undici's five-minute header/body defaults preempt our idle watchdog.
    const dispatcher = getGlobalDispatcher().compose(dispatch => (opts, handler) =>
      dispatch({ ...opts, headersTimeout: 0, bodyTimeout: 0 }, handler))
    const init = { method: 'POST', redirect: 'error' as const, signal: requestSignal, headers, body, dispatcher }
    const response = await send(url, init)
    headersMs = elapsed()
    status = response.status
    progress()
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {})
      throw new ImageFailure(response.ok ? 'empty_response' : 'http_error')
    }
    stage = 'body'
    const reader = response.body.getReader()
    const cancel = () => { void reader.cancel().catch(() => {}) }
    requestSignal.addEventListener('abort', cancel, { once: true })
    let text = ''
    try {
      requestSignal.throwIfAborted()
      if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new ImageFailure('response_too_large')
      const decoder = new TextDecoder('utf-8', { fatal: true })
      for (;;) {
        const { done, value } = await reader.read()
        requestSignal.throwIfAborted()
        if (!done && !value.byteLength) continue
        if (!done) {
          progress()
          responseBytes += value.byteLength
          if (responseBytes > MAX_RESPONSE_BYTES) throw new ImageFailure('response_too_large')
        }
        try { text += decoder.decode(value, { stream: !done }) } catch { throw new ImageFailure('invalid_utf8') }
        if (done) break
      }
    } finally {
      requestSignal.removeEventListener('abort', cancel)
      cancel()
      reader.releaseLock()
    }
    stage = 'decode'
    return decodeImage(text, provider, onUsage)
  } catch (error) {
    outcome = signal.aborted ? 'cancelled' : idle.signal.aborted ? 'idle_timeout'
      : error instanceof ImageFailure ? error.message : 'transport_error'
    const http = status === undefined ? '' : ` (HTTP ${status})`
    throw new ToolOutcomeUnknownError(`${provider} did not return a usable image${http}: ${outcome} at ${stage}. Charges may have occurred. Do not retry automatically.`)
  } finally {
    clearTimeout(timer)
    // Never log the prompt, remote payload, headers, URLs, or exception text.
    const summary = { provider, status, headersMs, responseBytes, elapsedMs: elapsed(), stage, outcome }
    console.info(`[image-generation] ${JSON.stringify(summary)}`)
  }
}
