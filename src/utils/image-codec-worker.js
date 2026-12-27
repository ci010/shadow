// JS asset: the same worker URL works in source and the Node build.
import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { GifReader } from 'omggif'
import decodeJpeg, { init as initJpeg } from '@jsquash/jpeg/decode.js'
import decodePng, { init as initPng } from '@jsquash/png/decode.js'
import decodeWebp, { init as initWebpDecoder } from '@jsquash/webp/decode.js'
import encode, { init as initWebp } from '@jsquash/webp/encode.js'

globalThis.ImageData = class ImageData {
  constructor(data, width, height) { Object.assign(this, { data, width, height }) }
}
const { width, height, bytes, mime = 'image/png', variant = 'lossless' } = workerData
const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
const wasm = path => readFile(new URL(import.meta.resolve(path)))

// PNG eXIf and WebP EXIF carry the same TIFF IFD0 as JPEG APP1.
function orientation(tiff) {
  if (!tiff || tiff.length < 10) return 1
  if (tiff.toString('latin1', 0, 6) === 'Exif\0\0') tiff = tiff.subarray(6)
  const le = tiff[0] === 73
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.length)
  if (tiff.length < 10 || view.getUint16(2, le) !== 42) return 1
  const offset = view.getUint32(4, le)
  if (offset + 2 > tiff.length) return 1
  const count = view.getUint16(offset, le)
  for (let i = offset + 2; i + 12 <= tiff.length && i < offset + 2 + count * 12; i += 12) {
    if (view.getUint16(i, le) !== 274 || view.getUint16(i + 2, le) !== 3 || view.getUint32(i + 4, le) !== 1) continue
    const n = view.getUint16(i + 8, le)
    if (n >= 1 && n <= 8) return n
  }
  return 1
}

function chunk(name) {
  const png = mime === 'image/png'
  for (let i = png ? 8 : 12; i + 8 <= input.length;) {
    const size = png ? input.readUInt32BE(i) : input.readUInt32LE(i + 4)
    if (i + 8 + size > input.length) return
    if (input.toString('latin1', i + (png ? 4 : 0), i + (png ? 8 : 4)) === name) return input.subarray(i + 8, i + 8 + size)
    i += 8 + size + (png ? 4 : size % 2)
  }
}

function checkFrame(x, y, w, h) {
  if (!w || !h || x + w > width || y + h > height) throw new Error('Invalid frame dimensions')
}

async function decode() {
  if (mime === 'image/jpeg') {
    await initJpeg({ wasmBinary: await wasm('@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm') })
    return [await decodeJpeg(bytes.buffer), orientation(workerData.exif && Buffer.from(workerData.exif))]
  }
  if (mime === 'image/png') {
    await initPng(await wasm('@jsquash/png/codec/pkg/squoosh_png_bg.wasm'))
    return [await decodePng(bytes.buffer), orientation(chunk('eXIf'))]
  }
  if (mime === 'image/gif') {
    const gif = new GifReader(input)
    const frame = gif.frameInfo(0)
    checkFrame(frame.x, frame.y, frame.width, frame.height)
    const data = new Uint8ClampedArray(width * height * 4)
    gif.decodeAndBlitFrameRGBA(0, data)
    return [{ width: gif.width, height: gif.height, data }, 1]
  }
  await initWebpDecoder({ wasmBinary: await wasm('@jsquash/webp/codec/dec/webp_dec.wasm') })
  const tag = orientation(chunk('EXIF'))
  const frame = chunk('ANMF')
  if (!frame) return [await decodeWebp(bytes.buffer), tag]
  // Wrap just the first animation frame (including optional ALPH) in a still RIFF.
  const x = frame.readUIntLE(0, 3) * 2, y = frame.readUIntLE(3, 3) * 2
  const w = frame.readUIntLE(6, 3) + 1, h = frame.readUIntLE(9, 3) + 1
  checkFrame(x, y, w, h)
  const still = Buffer.alloc(30 + frame.length - 16)
  still.write('RIFF'); still.writeUInt32LE(still.length - 8, 4); still.write('WEBPVP8X', 8)
  still.writeUInt32LE(10, 16); still[20] = 16
  still.writeUIntLE(w - 1, 24, 3); still.writeUIntLE(h - 1, 27, 3); frame.copy(still, 30, 16)
  const decoded = await decodeWebp(still.buffer)
  if (decoded.width !== w || decoded.height !== h) throw new Error('Invalid WebP frame')
  const data = new Uint8ClampedArray(width * height * 4)
  for (let row = 0; row < h; row++) data.set(decoded.data.subarray(row * w * 4, (row + 1) * w * 4), ((y + row) * width + x) * 4)
  return [{ width, height, data }, tag]
}

// Area average in premultiplied alpha. Write directly to the oriented output so
// even a 48 MP photo needs no second full-sized rotation buffer.
function resize(image, tag, limit) {
  const scale = Math.min(1, limit / Math.max(width, height))
  if (scale === 1 && tag === 1) return image
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale))
  const data = new Uint8ClampedArray(w * h * 4), src = image.data
  const flipX = [2, 3, 7, 8].includes(tag), flipY = [3, 4, 6, 7].includes(tag)
  for (let y = 0; y < h; y++) {
    const top = y * height / h, bottom = (y + 1) * height / h
    for (let x = 0; x < w; x++) {
      const left = x * width / w, right = (x + 1) * width / w
      let r = 0, g = 0, b = 0, a = 0
      for (let j = Math.floor(top); j < bottom; j++) {
        const dy = Math.min(bottom, j + 1) - Math.max(top, j)
        for (let i = Math.floor(left); i < right; i++) {
          const p = (j * width + i) * 4
          const weight = src[p + 3] * dy * (Math.min(right, i + 1) - Math.max(left, i))
          a += weight; r += src[p] * weight; g += src[p + 1] * weight; b += src[p + 2] * weight
        }
      }
      const u = flipX ? w - 1 - x : x, v = flipY ? h - 1 - y : y
      const p = 4 * (tag >= 5 ? u * h + v : v * w + u)
      if (a) { data[p] = r / a; data[p + 1] = g / a; data[p + 2] = b / a }
      data[p + 3] = a / ((right - left) * (bottom - top))
    }
  }
  return new ImageData(data, tag >= 5 ? h : w, tag >= 5 ? w : h)
}

try {
  const [image, tag] = await decode()
  if (image.width !== width || image.height !== height) throw new Error('Decoded dimensions mismatch')
  await initWebp({ wasmBinary: await wasm('@jsquash/webp/codec/enc/webp_enc.wasm') })
  let result
  if (variant === 'lossless') {
    // Keep model screenshots pixel-exact or let the caller retain the original.
    if (tag !== 1) throw new Error('Keep original orientation metadata')
    result = await encode(image, { lossless: 1, near_lossless: 100, exact: 1, quality: 75, method: 3, low_memory: 1 })
  } else {
    const limit = { thumb: 420, preview: 1280, model: 2048 }[variant]
    const resized = resize(image, tag, limit)
    for (const quality of variant === 'model' ? [92, 84, 72] : [variant === 'preview' ? 88 : 82]) {
      result = await encode(resized, { quality, method: 3, low_memory: 1, use_sharp_yuv: 1 })
      if (result.byteLength <= 5 * 1024 * 1024) break
      result = undefined
    }
  }
  if (!result) throw new Error('Image too large')
  parentPort.postMessage(new Uint8Array(result), [result])
} catch {
  parentPort.postMessage(null)
}
