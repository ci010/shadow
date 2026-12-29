import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, readFile, readdir, realpath, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { saveToolImages } from '../sessions/tool-images.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { MAX_IMAGE_BYTES } from '../utils/image-input.ts'
import { loadImage, storeImage } from './assets.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const part = { type: 'image_url' as const, image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }
const id = createHash('sha256').update(png).digest('hex')
const signal = new AbortController().signal

test('assets and live tool media share one immutable file, including simultaneous saves', () => withTempWorkspace(async dir => {
  const [asset, paths] = await Promise.all([storeImage(dir, part, signal), saveToolImages(dir, [part], signal)])
  const root = join(await realpath(dir), 'uploads', 'tool-images')
  assert.deepEqual(asset, { id, path: join(root, `${id}.png`), mime: 'image/png', width: 1, height: 1, bytes: png.length })
  assert.deepEqual(paths, [asset.path])
  const before = await stat(asset.path)
  await saveToolImages(dir, [part], signal)
  assert.equal((await stat(asset.path)).mtimeMs, before.mtimeMs)
  assert.deepEqual(await readdir(root), [`${id}.png`])
  for (const ref of [id, asset.path, `uploads/tool-images/${id}.png`]) {
    assert.deepEqual(await loadImage(dir, ref, signal), { asset, bytes: png })
  }
}))

test('upload import preserves bytes even after replacement; legacy snapshots need no index', () => withTempWorkspace(async dir => {
  const root = join(dir, 'uploads', 'photos')
  await mkdir(root, { recursive: true })
  const file = join(root, 'test.PNG')
  await writeFile(file, png)
  const imported = await loadImage(dir, 'uploads/photos/test.PNG', signal)
  assert.equal(imported.asset.id, id)
  assert.notEqual(imported.asset.path, file)
  assert.deepEqual(await loadImage(dir, file, signal), imported)
  await writeFile(file, 'replaced')
  assert.deepEqual(await loadImage(dir, id, signal), imported)
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
  const legacy = createHash('sha256').update(gif).digest('hex')
  await writeFile(join(dir, 'uploads', 'tool-images', `${legacy}.gif`), gif)
  assert.deepEqual((await loadImage(dir, legacy, signal)).bytes, gif)
}))

test('restrict paths and reject stale snapshots instead of importing them under a new ID', () => withTempWorkspace(async dir => {
  const other = join(dir, 'other')
  const asset = await storeImage(other, part, signal)
  const session = join(dir, 'session')
  const root = join(session, 'uploads', 'tool-images')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'fake.png'), png)
  for (const ref of [id, asset.path, 'uploads/../../other/uploads/tool-images/' + id + '.png', 'uploads/tool-images/fake.png',
    'uploads\\..\\fake.png', 'https://example.org/a.png', 'file://' + asset.path, part.image_url.url, 'fake.png']) {
    await assert.rejects(loadImage(session, ref, signal))
  }
  const changed = Buffer.concat([png, Buffer.from('changed')])
  await writeFile(asset.path, changed)
  await assert.rejects(loadImage(other, asset.path, signal), /hash/)
  await assert.rejects(loadImage(other, id, signal), /hash/)
  await assert.rejects(storeImage(other, part, signal), /identity/)
  assert.deepEqual(await readFile(asset.path), changed)
}))

test('block linked directories, files and hardlinks on import and publish', () => withTempWorkspace(async dir => {
  const outside = join(dir, 'outside')
  await mkdir(outside)
  const file = join(outside, 'a.png')
  await writeFile(file, png)
  for (const path of ['uploads', 'uploads/tool-images']) {
    const session = join(dir, path.replace('/', '-'))
    await mkdir(join(session, path, '..'), { recursive: true })
    await symlink(outside, join(session, path), 'junction')
    await assert.rejects(storeImage(session, part, signal))
    await assert.rejects(loadImage(session, `${path}/a.png`, signal))
  }
  const session = join(dir, 'files')
  const uploads = join(session, 'uploads')
  await mkdir(join(uploads, 'tool-images'), { recursive: true })
  await symlink(outside, join(uploads, 'nested'), 'junction')
  await assert.rejects(loadImage(session, 'uploads/nested/a.png', signal))
  if (process.platform !== 'win32') {
    await symlink(file, join(uploads, 'alias.png'))
    await assert.rejects(loadImage(session, 'uploads/alias.png', signal))
  }
  await link(file, join(uploads, 'linked.png'))
  await link(file, join(uploads, 'tool-images', `${id}.png`))
  await assert.rejects(loadImage(session, 'uploads/linked.png', signal))
  await assert.rejects(storeImage(session, part, signal))
  assert.deepEqual(await readdir(outside), ['a.png'])
}))

test('check MIME, header, pixel and byte bounds, and cancellation', () => withTempWorkspace(async dir => {
  const uploads = join(dir, 'uploads')
  await mkdir(uploads)
  const big = Buffer.from(png)
  big.writeUInt32BE(25_000_001, 16)
  await writeFile(join(uploads, 'big.png'), big)
  await writeFile(join(uploads, 'fake.jpg'), png)
  await writeFile(join(uploads, 'bad.png'), 'not an image')
  await writeFile(join(uploads, 'large.png'), png)
  await truncate(join(uploads, 'large.png'), MAX_IMAGE_BYTES + 1)
  for (const name of ['big.png', 'fake.jpg', 'bad.png', 'large.png']) await assert.rejects(loadImage(dir, `uploads/${name}`, signal))
  await assert.rejects(storeImage(dir, { ...part, image_url: { url: part.image_url.url.replace('png', 'jpeg') } }, signal), /MIME/)
  await assert.rejects(storeImage(dir, part, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(loadImage(dir, id, AbortSignal.abort()), { name: 'AbortError' })
}))
