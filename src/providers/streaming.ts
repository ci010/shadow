import { observeStreamText, observeToolDelta } from './request-meter.ts'
import { deliverDelta, type ProviderDelta } from './stream-observer.ts'
export { streamRequested, withStreamObserver, type ProviderDelta } from './stream-observer.ts'

export function emitDelta(event: ProviderDelta) {
  if (event.type === 'text') observeStreamText(event.text)
  if (event.type === 'tool') observeToolDelta()
  deliverDelta(event)
}

const maxBodyBytes = 32 * 1024 * 1024
const maxEventChars = 4 * 1024 * 1024
async function* responseText(response: Response, signal?: AbortSignal) {
  if (!response.body) throw new Error('Missing provider response body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0, ended = false
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      signal?.throwIfAborted()
      const next = await reader.read()
      signal?.throwIfAborted()
      if (next.done) {
        ended = true
        const tail = decoder.decode()
        if (tail) yield tail
        return
      }
      bytes += next.value.byteLength
      if (bytes > maxBodyBytes) throw new Error('Provider response exceeds the byte limit')
      const text = decoder.decode(next.value, { stream: true })
      if (text) yield text
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (!ended) cancel()
    reader.releaseLock()
  }
}

export async function boundedJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  let text = ''
  for await (const chunk of responseText(response, signal)) text += chunk
  try { return JSON.parse(text) }
  catch { throw new Error('Malformed provider JSON response') }
}

/** Incremental SSE framing. Newline styles, comments and fragmented UTF-8 are
 * transport details. Only the adapter may interpret a terminal event. */
export async function* sseEvents(response: Response, signal?: AbortSignal): AsyncGenerator<{ event?: string; data: string }> {
  let line = '', event: string | undefined, size = 0, skipLF = false
  let data: string[] = []
  for await (const chunk of responseText(response, signal)) {
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]
      if (skipLF) {
        skipLF = false
        if (ch === '\n') { start = i + 1; continue }
      }
      if (ch !== '\n' && ch !== '\r') continue
      skipLF = ch === '\r'
      line += chunk.slice(start, i)
      start = i + 1
      size += line.length + 1
      if (size > maxEventChars) throw new Error('Provider SSE event exceeds the size limit')
      if (!line) {
        if (data.length) {
          signal?.throwIfAborted()
          yield { event, data: data.join('\n') }
        }
        data = []; event = undefined; size = 0
      } else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5))
      else if (line === 'data') data.push('')
      else if (line.startsWith('event:')) event = line.slice(6).trim()
      line = ''
    }
    line += chunk.slice(start)
    if (size + line.length > maxEventChars) throw new Error('Provider SSE event exceeds the size limit')
  }
  if (line.trim() || data.length || event) throw new Error('Incomplete provider SSE event')
}
