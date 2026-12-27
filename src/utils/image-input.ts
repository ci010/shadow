import { open } from 'node:fs/promises'
import { extname } from 'node:path'
import { createHash } from 'node:crypto'
import { imageHeader, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_PIXELS } from './image-variants.ts'
import { modelCopy, modelCopyFromFile, uploadHeader } from './chat-image-file.ts'
import { optimizePngForModel } from './image-optimization.ts'
import type { ImageContentPart } from '../providers/provider.ts'

export { MAX_CHAT_IMAGE_BYTES }

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_IMAGE_DATA_URL_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 'data:image/jpeg;base64,'.length
export const MAX_IMAGE_PIXELS = 25_000_000
export const MAX_TOOL_IMAGES = 4
interface ImageInput {
  part: ImageContentPart; width: number; height: number; mime: string; originalSha256?: string
}
const extensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tiff', '.tif', '.svg', '.avif', '.heic', '.heif', '.ico'])

export function isImagePath(path: string): boolean {
  if (path.startsWith('data:image/')) return true
  return extensions.has(extname(/^https?:\/\//i.test(path) ? new URL(path).pathname : path).toLowerCase())
}

function validate(bytes: Uint8Array, chat: boolean, expectedMime?: string) {
  if (!bytes.length || bytes.length > (chat ? MAX_CHAT_IMAGE_BYTES : MAX_IMAGE_BYTES)) {
    throw new RangeError(`Image must be nonempty and at most ${chat ? 16 : 5} MiB. Resize or crop it before reading.`)
  }
  const { mime, width, height } = imageHeader(bytes, expectedMime)
  if (!width || !height || width * height > (chat ? MAX_CHAT_IMAGE_PIXELS : MAX_IMAGE_PIXELS)) {
    throw new RangeError(`Image dimensions exceed ${chat ? 48 : 25} million pixels. Resize or crop it before reading.`)
  }
  return { mime, width, height }
}

export function validateChatImage(bytes: Uint8Array): { mime: string } {
  return validate(bytes, true)
}

/** Immutable bytes are stored in the existing multimodal history, not reread from mutable paths. */
export function imageFromBytes(bytes: Uint8Array, expectedMime?: string): ImageInput {
  return asImageInput(bytes, validate(bytes, false, expectedMime))
}

function asImageInput(bytes: Uint8Array, header: ReturnType<typeof validate>): ImageInput {
  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  return { ...header, part: {
    type: 'image_url', image_url: { url: `data:${header.mime};base64,${base64}`, detail: 'auto' },
  } }
}

function parseImageDataUrl(url: string, chat = false): { bytes: Uint8Array; mime: string } {
  const max = chat ? MAX_CHAT_IMAGE_BYTES : MAX_IMAGE_BYTES
  const match = url.length <= Math.ceil(max / 3) * 4 + 23 && /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/i.exec(url)
  if (!match || match[2].length > Math.ceil(max / 3) * 4) {
    throw new Error(`Expected a PNG, JPEG, GIF or WebP data URL of at most ${max / 1048576} MiB.`)
  }
  return { bytes: Buffer.from(match[2], 'base64'), mime: match[1] }
}

export function validatedImageFromDataUrl(url: string): ReturnType<typeof imageFromBytes> {
  const { bytes, mime } = parseImageDataUrl(url)
  return imageFromBytes(bytes, mime)
}

export function imageFromDataUrl(url: string): ImageContentPart {
  return validatedImageFromDataUrl(url).part
}

async function modelImageFromBytes(
  bytes: Uint8Array, expectedMime?: string, signal?: AbortSignal, chat = false, optimizePng = true,
): Promise<ImageInput> {
  signal?.throwIfAborted()
  const header = validate(bytes, chat, expectedMime)
  const pixels = header.width * header.height
  if (chat && (bytes.length > MAX_IMAGE_BYTES || pixels > MAX_IMAGE_PIXELS)) {
    const result = await modelCopy(bytes, MAX_IMAGE_BYTES, signal)
    return { ...imageFromBytes(result, 'image/webp'), originalSha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const original = asImageInput(bytes, header)
  if (!optimizePng || original.mime !== 'image/png') return original
  const optimized = await optimizePngForModel(bytes, original.width, original.height, signal)
  signal?.throwIfAborted()
  if (optimized) {
    try {
      const converted = imageFromBytes(optimized, 'image/webp')
      if (converted.width === original.width && converted.height === original.height) {
        return { ...converted, originalSha256: createHash('sha256').update(bytes).digest('hex') }
      }
    } catch { /* Invalid codec output must not break a valid original input. */ }
  }
  return original
}

/** Validate first; only the model copy changes. Source URLs/files remain untouched. */
export async function imageFromDataUrlForModel(url: string, signal?: AbortSignal, chat = false): Promise<ImageContentPart> {
  signal?.throwIfAborted()
  const { bytes, mime } = parseImageDataUrl(url, chat)
  return (await modelImageFromBytes(bytes, mime, signal, chat)).part
}

export async function readImage(path: string, signal?: AbortSignal, options?: { optimizeForModel?: boolean; chatUpload?: boolean }) {
  signal?.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('Image input must be a regular file.')
    if (!stat.size) throw new Error('Image must be nonempty.')
    if (options?.chatUpload) {
      const { width, height } = await uploadHeader(file)
      if (stat.size > MAX_IMAGE_BYTES || width * height > MAX_IMAGE_PIXELS) {
        const { output, originalSha256 } = await modelCopyFromFile(path, file, MAX_IMAGE_BYTES, signal)
        return { ...imageFromBytes(output, 'image/webp'), originalSha256 }
      }
    } else if (stat.size > MAX_IMAGE_BYTES) throw new Error('Image exceeds 5 MiB. Resize or crop it before reading.')
    // Bound allocation even if the file grows after stat.
    const bytes = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < bytes.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    signal?.throwIfAborted()
    if (length > stat.size) throw new Error('Image changed while reading.')
    return options?.optimizeForModel || options?.chatUpload
      ? await modelImageFromBytes(bytes.subarray(0, length), undefined, signal, options.chatUpload, !!options.optimizeForModel)
      : imageFromBytes(bytes.subarray(0, length))
  } finally { await file.close() }
}
