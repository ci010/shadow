import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import encode, { init } from '@jsquash/jpeg/encode.js'
import { imageVariant } from './image-variants.ts'
import { imageFromBytes, readImage, validateChatImage, MAX_CHAT_IMAGE_BYTES, MAX_IMAGE_BYTES } from './image-input.ts'
import { prepareNewMessageImages } from '../providers/new-message-images.ts'

async function jpeg() {
  await init({ wasmBinary: await readFile(new URL(import.meta.resolve('@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm'))) })
  const width = 2100, height = 1050
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  const raw = Buffer.from(await encode({ width, height, data, colorSpace: 'srgb' }))
  // APP1: little endian IFD0, orientation 6 (clockwise).
  const exif = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex')
  return Buffer.concat([raw.subarray(0, 2), exif, raw.subarray(2)])
}

test('only explicit chat uploads and new inline user JPEGs get a bounded, oriented model copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-jpeg-'))
  try {
    const path = join(dir, 'photo.jpg')
    const small = await jpeg()
    await writeFile(path, small)
    const unchanged = await readImage(path, undefined, { chatUpload: true })
    assert.equal(unchanged.originalSha256, undefined)
    assert.equal(unchanged.part.image_url.url, imageFromBytes(small).part.image_url.url)
    for (const [variant, size] of [['thumb', 420], ['preview', 1280]] as const) {
      const output = await imageVariant(small, variant)
      assert.ok(output)
      const image = imageFromBytes(output, 'image/webp')
      assert.deepEqual([image.width, image.height], [size / 2, size])
    }
    const source = Buffer.alloc(12 * 1024 * 1024)
    small.copy(source)
    await writeFile(path, source)
    assert.equal(validateChatImage(source).mime, 'image/jpeg')
    await assert.rejects(readImage(path), /5 MiB/)
    await assert.rejects(readImage(path, undefined, { optimizeForModel: true }), /5 MiB/)
    const model = await readImage(path, undefined, { chatUpload: true })
    assert.deepEqual([model.mime, model.width, model.height], ['image/webp', 1024, 2048])
    assert.equal(model.originalSha256, createHash('sha256').update(source).digest('hex'))
    assert.ok(!('originalSha256' in model.part))
    assert.ok(Buffer.from(model.part.image_url.url.split(',')[1], 'base64').length <= MAX_IMAGE_BYTES)
    assert.deepEqual(await readFile(path), source)
    const url = 'data:image/jpeg;base64,' + source.toString('base64')
    const content = [{ type: 'image_url' as const, image_url: { url } }]
    const [prepared] = await prepareNewMessageImages([{ role: 'user', content }])
    assert.ok(Array.isArray(prepared.content) && prepared.content[0].type === 'image_url')
    assert.equal(prepared.content[0].image_url.url, model.part.image_url.url)
    assert.equal(content[0].image_url.url, url)
    await assert.rejects(prepareNewMessageImages([{ role: 'tool', content }]), /5 MiB/)
    const huge = Buffer.alloc(MAX_CHAT_IMAGE_BYTES + 1)
    small.copy(huge)
    assert.throws(() => validateChatImage(huge), /16 MiB/)
    const sof = Math.max(small.indexOf(Buffer.from('ffc2', 'hex')), small.indexOf(Buffer.from('ffc0', 'hex')))
    small.writeUInt16BE(6000, sof + 5); small.writeUInt16BE(8000, sof + 7)
    assert.equal(validateChatImage(small).mime, 'image/jpeg')
    small.writeUInt16BE(8001, sof + 7)
    assert.throws(() => validateChatImage(small), /48 million/)
    assert.equal(await imageVariant(small, 'thumb'), undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('GIF and WebP preserve transparency without upscaling, cancellation propagates', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const webp = await imageVariant(gif, 'thumb')
  assert.ok(webp)
  const output = await imageVariant(webp, 'preview')
  assert.ok(output)
  const { default: decode, init } = await import('@jsquash/webp/decode.js')
  await init({ wasmBinary: await readFile(new URL(import.meta.resolve('@jsquash/webp/codec/dec/webp_dec.wasm'))) })
  const image = await decode(Uint8Array.from(output).buffer)
  assert.deepEqual([image.width, image.height, image.data[3]], [1, 1, 0])
  const controller = new AbortController()
  const pending = imageVariant(gif, 'thumb', controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(await imageVariant(Buffer.from('not an image'), 'preview'), undefined)
})

test('high resolution uploads above 48 MP are reduced on disk even when the file is small', async () => {
  const { default: sharp } = await import('sharp')
  const dir = await mkdtemp(join(tmpdir(), 'shadow-high-res-'))
  try {
    const path = join(dir, 'camera.jpg')
    await sharp({ create: { width: 8192, height: 6144, channels: 3, background: 'blue' } }).jpeg().toFile(path)
    assert.ok((await readFile(path)).length < MAX_IMAGE_BYTES)
    await assert.rejects(readImage(path), /25 million pixels/)
    const model = await readImage(path, undefined, { chatUpload: true })
    assert.deepEqual([model.mime, model.width, model.height], ['image/webp', 2048, 1536])
    assert.equal(model.originalSha256, createHash('sha256').update(await readFile(path)).digest('hex'))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
