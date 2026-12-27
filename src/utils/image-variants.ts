import { imageSize } from 'image-size'
import { runImageCodec } from './image-optimization.ts'

export const MAX_CHAT_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_CHAT_IMAGE_PIXELS = 48_000_000
const formats = new Map([['png', 'image/png'], ['jpg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp']])

/** Walk JPEG segments, not individual bytes. Bound header work even on malformed input. */
function jpegSize(bytes: Buffer) {
  let exif: Buffer | undefined
  let i = 2
  for (let count = 0; count < 4096 && i < bytes.length; count++) {
    if (bytes[i++] !== 0xff) break
    while (bytes[i] === 0xff) i++
    const marker = bytes[i++]
    const size = bytes.readUInt16BE(i)
    if (size < 2 || i + size > bytes.length) break
    if (marker === 0xe1 && bytes.toString('latin1', i + 2, i + 8) === 'Exif\0\0') exif = bytes.subarray(i + 8, i + size)
    if (marker >= 0xc0 && marker <= 0xc2 && size >= 7) {
      return { type: 'jpg', width: bytes.readUInt16BE(i + 5), height: bytes.readUInt16BE(i + 3), exif }
    }
    if (marker === 0xda || marker === 0xd9) break
    i += size
  }
  throw new Error('Invalid JPEG')
}

export function imageHeader(bytes: Uint8Array, expectedMime?: string) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let info
  try {
    // PNG, GIF and WebP store dimensions in the first 30 bytes. Do not feed
    // arbitrary multi-megabyte uploads to the other format sniffers.
    info = buffer[0] === 255 && buffer[1] === 216 ? jpegSize(buffer) : imageSize(buffer.subarray(0, 512))
  } catch { throw new Error('Invalid image header. Supported image formats: PNG, JPEG, GIF and WebP.') }
  const mime = formats.get(info.type ?? '')
  if (!mime) throw new Error('Unsupported image format. Convert to PNG, JPEG, GIF or WebP before reading.')
  if (expectedMime && expectedMime.toLowerCase() !== mime) throw new Error('Image MIME type does not match its bytes.')
  const { width, height } = info
  return { mime, width, height, exif: 'exif' in info ? info.exif : undefined }
}

export async function imageVariant(bytes: Uint8Array, variant: 'thumb' | 'preview' | 'model', signal?: AbortSignal): Promise<Uint8Array | undefined> {
  signal?.throwIfAborted()
  if (!bytes.length || bytes.length > MAX_CHAT_IMAGE_BYTES) return
  let header
  try { header = imageHeader(bytes) } catch { return }
  const { width, height, mime, exif } = header
  if (!width || !height || width * height > MAX_CHAT_IMAGE_PIXELS || Math.max(width, height) > 65535) return
  return runImageCodec(bytes, { width, height, mime, variant, exif }, signal)
}
