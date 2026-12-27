export type PhotoQuality = 'standard' | 'original'

// A JPEG-only allowlist avoids flattening alpha, animation, and lossless
// screenshots. Never infer contents from the extension alone.
export function standardPhotoCandidate(file: File): boolean {
  return file.size >= 512 * 1024 && /\.jpe?g$/i.test(file.name)
    && (!file.type || file.type === 'image/jpeg')
    && !/screen[\s_-]*(shot|capture)|截图|截屏|屏幕快照|截圖|scan|document|whiteboard|clipboard|pasted|粘贴|扫描/i.test(file.name)
}

// Bound decoded memory before handing pixels to the browser. Unknown headers,
// unusual aspect ratios and multi-picture JPEGs are safer to preserve as-is.
function canResize(header: DataView): boolean {
  if (header.getUint16(0) !== 0xffd8) return false
  let eligible = false
  for (let pos = 2; pos + 4 <= header.byteLength;) {
    const marker = header.getUint16(pos)
    if (marker === 0xffda) return eligible
    const length = header.getUint16(pos + 2)
    if (length < 2 || pos + 2 + length > header.byteLength || marker < 0xff00) return false
    if (marker === 0xffe2 && length >= 6 && header.getUint32(pos + 4) === 0x4d504600) return false
    if ((marker === 0xffc0 || marker === 0xffc2) && length >= 8) {
      const h = header.getUint16(pos + 5), w = header.getUint16(pos + 7)
      const long = Math.max(w, h)
      eligible = long > 2048 && long <= 1.8 * Math.min(w, h) && w * h <= 32_000_000
    }
    pos += 2 + length
  }
  return false
}

export async function standardPhoto(file: File, signal: AbortSignal): Promise<File> {
  if (!standardPhotoCandidate(file) || typeof createImageBitmap !== 'function') return file
  let image: ImageBitmap | undefined
  let canvas: HTMLCanvasElement | undefined
  try {
    const header = await file.slice(0, 256 * 1024).arrayBuffer()
    if (signal.aborted || !canResize(new DataView(header))) return file
    image = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const scale = 2048 / Math.max(image.width, image.height)
    if (signal.aborted || scale >= 1) return file
    canvas = document.createElement('canvas')
    canvas.width = Math.round(image.width * scale)
    canvas.height = Math.round(image.height * scale)
    const context = canvas.getContext('2d')
    if (!context) return file
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    image.close()
    image = undefined
    const output = await new Promise<Blob | null>(resolve => canvas!.toBlob(resolve, 'image/jpeg', 0.86))
    if (!output || output.type !== 'image/jpeg' || !output.size || output.size >= file.size) return file
    return new File([output], file.name, { type: output.type, lastModified: file.lastModified })
  } catch {
    // Missing browser capabilities, unsupported data or insufficient memory.
    return file
  } finally {
    image?.close()
    if (canvas) canvas.width = canvas.height = 0
  }
}
