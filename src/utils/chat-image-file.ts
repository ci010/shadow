import { createHash } from 'node:crypto'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { imageHeader } from './image-variants.ts'

// Inspect only a bounded header at admission. Large files stay on Main even
// when the selected workspace is on a Child.
export const IMAGE_HEADER_BYTES = 1024 * 1024
export async function uploadHeader(file: FileHandle) {
  const { size } = await file.stat()
  const bytes = Buffer.alloc(Math.min(size, IMAGE_HEADER_BYTES))
  const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
  const header = imageHeader(bytes.subarray(0, bytesRead))
  if (!header.width || !header.height) throw new Error('Invalid image dimensions.')
  return header
}

export async function uploadMime(path: string) {
  const file = await open(path, 'r')
  try { return (await uploadHeader(file)).mime } finally { await file.close() }
}

export class ImageConversionError extends Error {}

// Serialize native conversions, not just individual encode attempts. File input
// allows libvips to shrink during decode instead of buffering the source in JS.
let tail: Promise<unknown> = Promise.resolve()
export function modelCopy(input: string | Uint8Array, maxBytes: number, signal?: AbortSignal) {
  const result = tail.then(async () => {
    signal?.throwIfAborted()
    try {
      const { default: sharp } = await import('sharp')
      // Keep the decoder's safety checks. Use the first frame for animated
      // originals, and bake the orientation into the model copy only.
      for (const [edge, quality] of [[2048, 92], [2048, 78], [1440, 76], [960, 72]] as const) {
        signal?.throwIfAborted()
        const output = await sharp(input, { sequentialRead: true, pages: 1 })
          .autoOrient().resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality }).timeout({ seconds: 45 }).toBuffer()
        signal?.throwIfAborted()
        if (output.length && output.length <= maxBytes) return output
      }
    } catch (cause) {
      signal?.throwIfAborted()
      throw new ImageConversionError('Could not create a model image.', { cause })
    }
    throw new ImageConversionError('Could not fit the model image budget.')
  })
  // Cancellation releases the caller immediately but must not open another
  // native slot before an in-flight encode actually finishes.
  tail = result.then(() => {}, () => {})
  if (!signal) return result
  return new Promise<Buffer>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

export async function modelCopyFromFile(path: string, file: FileHandle, maxBytes: number, signal?: AbortSignal) {
  const before = await file.stat()
  const hash = createHash('sha256')
  for await (const chunk of file.createReadStream({ start: 0, end: before.size - 1, autoClose: false, signal })) hash.update(chunk)
  const output = await modelCopy(path, maxBytes, signal)
  const after = await stat(path)
  if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.ctimeMs !== before.ctimeMs) {
    throw new Error('Image changed while reading.')
  }
  return { output, originalSha256: hash.digest('hex') }
}
