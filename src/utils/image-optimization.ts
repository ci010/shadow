import { Worker } from 'node:worker_threads'

// Small screenshots can still have substantial lossless savings; skip only tiny assets.
export const MIN_OPTIMIZE_IMAGE_BYTES = 8 * 1024
export const IMAGE_OPTIMIZATION_TIMEOUT_MS = 10_000
let pending: Promise<unknown> = Promise.resolve()
let queuedBytes = 0
let queued = 0
interface CodecRequest {
  width: number; height: number; mime: string; variant: 'thumb' | 'preview' | 'model' | 'lossless'; exif?: Uint8Array
}

/** Best-effort model-copy optimization; never mutate the attachment or block the event loop. */
export async function optimizePngForModel(
  bytes: Uint8Array, width: number, height: number, signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  signal?.throwIfAborted()
  if (bytes.length < MIN_OPTIMIZE_IMAGE_BYTES) return
  // Don't reduce high-bit-depth images, flatten APNG, or discard non-standard gamma.
  if (bytes[24] !== 8 || hasUnsupportedChunks(bytes)) return
  return runImageCodec(bytes, { width, height, mime: 'image/png', variant: 'lossless' }, signal)
}

/** All variants share one worker slot. Bound both retained input and outstanding jobs. */
export async function runImageCodec(bytes: Uint8Array, request: CodecRequest, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  signal?.throwIfAborted()
  const retained = bytes.buffer.byteLength
  if (queued >= 24 || queuedBytes + retained > 96 * 1024 * 1024) return
  queued++
  queuedBytes += retained
  const result = pending.then(() => {
    signal?.throwIfAborted()
    return convert(bytes, request, signal)
  }).finally(() => { queued--; queuedBytes -= retained })
  pending = result.then(() => undefined, () => undefined)
  if (!signal) return result
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(signal.reason) }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    result.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    if (signal.aborted) onAbort()
  })
}

async function convert(bytes: Uint8Array, request: CodecRequest, signal?: AbortSignal) {
  return await new Promise<Uint8Array | undefined>((resolve, reject) => {
    let worker: Worker
    try {
      const copy = Uint8Array.from(bytes)
      worker = new Worker(new URL('./image-codec-worker.js', import.meta.url), {
        execArgv: [], transferList: [copy.buffer],
        workerData: { ...request, bytes: copy, exif: request.exif && Uint8Array.from(request.exif) },
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      })
    } catch { resolve(undefined); return }
    let settled = false
    const finish = (result?: Uint8Array, aborted = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      // Hold the single-worker slot until termination completes, including timeout.
      void worker.terminate().then(() => {
        if (aborted) reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
        else resolve(result)
      }, () => aborted ? reject(signal?.reason) : resolve(undefined))
    }
    const onAbort = () => finish(undefined, true)
    const timer = setTimeout(() => finish(), IMAGE_OPTIMIZATION_TIMEOUT_MS)
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.once('message', (result: unknown) => {
      finish(result instanceof Uint8Array && (request.variant !== 'lossless' || result.length < bytes.length) ? result : undefined)
    })
    worker.once('error', () => finish())
    worker.once('exit', () => finish())
    if (signal?.aborted) onAbort()
  })
}

function hasUnsupportedChunks(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset)
    if (size > bytes.length - offset - 12) return true // malformed: don't decode
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (type === 'acTL') return true
    if (type === 'gAMA' && (size !== 4 || view.getUint32(offset + 8) !== 45455)) return true
    offset += size + 12
  }
  return false
}
