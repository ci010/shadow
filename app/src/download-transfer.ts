import { t } from './i18n.ts'

export type DownloadJob = {
  id: string
  name: string
  status: 'queued' | 'connecting' | 'downloading' | 'retrying' | 'saving' | 'saved' | 'handed-off' | 'failed' | 'cancelled'
  received: number
  total?: number
  speed: number
  error?: string
  canReveal: boolean
  startedAt: number
  finishedAt?: number
}

export interface DownloadSink {
  append(bytes: Uint8Array): Promise<void>
  finish(): Promise<'saved' | 'handed-off'>
  cancel(): Promise<void>
}

class Interrupted extends Error {}
export class DownloadFailure extends Error {}

function backoff(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

function contentLength(response: Response) {
  const raw = response.headers.get('content-length')
  return raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) && !response.headers.has('content-encoding')
    ? Number(raw) : undefined
}

/** Only retry transport failures. Never append to a different representation, or retry a disk error. */
export async function transfer(job: DownloadJob, signal: AbortSignal,
  request: (headers: Headers, signal: AbortSignal) => Promise<Response>,
  open: (mime: string) => Promise<DownloadSink>, wait = backoff) {
  let sink: DownloadSink | undefined
  let tag: string | undefined
  const start = performance.now()
  let firstByteMs: number | undefined
  let writeMs = 0, retries = 0, resumed = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      job.status = 'connecting'
      const headers = new Headers()
      const offset = job.received
      let received = offset
      if (offset && tag) {
        headers.set('Range', `bytes=${offset}-`)
        headers.set('If-Range', tag)
      }
      const attempt = new AbortController()
      const network = AbortSignal.any([signal, attempt.signal])
      let timer: ReturnType<typeof setTimeout> | undefined
      // Reset on each network read. Disk backpressure must not count as a network stall.
      async function read<T>(next: () => Promise<T>) {
        timer = setTimeout(() => attempt.abort(), 60_000)
        try { return await next() }
        catch (error) {
          if (error instanceof TypeError || attempt.signal.aborted) throw new Interrupted()
          throw error
        } finally { clearTimeout(timer) }
      }
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const response = await read(() => request(headers, network))
        signal.throwIfAborted()
        reader = response.body?.getReader()
        if (![200, 206].includes(response.status)) {
          const status = response.status
          if ([408, 502, 503, 504].includes(status) && retries < 2) throw new Interrupted()
          const reason = status === 401 || status === 403 ? t('File access was denied. Please retry the download.')
            : status === 404 ? t('The file is missing or outside the folders accessible to this conversation.') : t('Please try again.')
          throw new DownloadFailure(t('Download failed ({status}). {reason}', { status, reason }))
        }
        const etag = response.headers.get('etag')
        const length = contentLength(response)
        if (response.status === 206) {
          if (!offset || !tag || etag !== tag || job.total === undefined || response.headers.has('content-encoding') ||
            response.headers.get('content-range') !== `bytes ${offset}-${job.total - 1}/${job.total}` ||
            (length !== undefined && length !== job.total - offset)) throw new Error('Invalid partial response')
          resumed++
        } else {
          // If-Range mismatch or no range support: discard the partial before writing byte zero.
          if (sink) { await sink.cancel(); sink = undefined }
          job.received = received = 0
          job.total = length
          tag = length && etag && /^"[^"\r\n]+"$/.test(etag) && response.headers.get('accept-ranges') === 'bytes' ? etag : undefined
        }
        signal.throwIfAborted()
        sink ??= await open(response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream')
        let last = performance.now(), previous = received, published = -Infinity
        job.status = 'downloading'
        while (reader) {
          signal.throwIfAborted()
          const chunk = await read(() => reader!.read())
          if (chunk.done) break
          const before = performance.now()
          firstByteMs ??= Math.round(before - start)
          if (job.total !== undefined && received + chunk.value.length > job.total) throw new Error('Excess data')
          await sink.append(chunk.value)
          const now = performance.now()
          writeMs += now - before
          received += chunk.value.length
          if (now - published >= 120) {
            job.received = received
            published = now
          }
          if (now - last >= 350) {
            const rate = (received - previous) * 1000 / (now - last)
            job.speed = job.speed ? 0.65 * job.speed + 0.35 * rate : rate
            previous = received
            last = now
          }
        }
        if (job.total !== undefined && received !== job.total) throw new Interrupted()
        break
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof Interrupted) || retries >= 2) throw error
        if (received === job.total) tag = undefined
      } finally {
        job.received = received
        attempt.abort()
        void reader?.cancel().catch(() => {})
      }
      job.speed = 0
      job.status = 'retrying'
      await wait(700 * 2 ** retries++, signal)
    }
    signal.throwIfAborted()
    job.status = 'saving'
    const before = performance.now()
    job.status = await sink.finish()
    writeMs += performance.now() - before
    sink = undefined
  } finally {
    await sink?.cancel().catch(() => {})
    job.speed = 0
    // Local timings only. Never include names, URLs, tickets or server error text.
    console.debug('[download]', { firstByteMs, elapsedMs: Math.round(performance.now() - start),
      writeMs: Math.round(writeMs), bytes: job.received, retries, resumed })
  }
}
