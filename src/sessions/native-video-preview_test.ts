import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { resolveNativeVideoPreview, saveNativeVideoPreview } from './native-video-preview.ts'

const jpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsATX9//9k='
const frame = { timestamp_seconds: 1.125, image_url: `data:image/jpeg;base64,${jpeg}` }
const path = `uploads/native-video/${createHash('sha256').update(Buffer.from(jpeg, 'base64')).digest('hex')}.jpeg`
const signal = new AbortController().signal

test('native snapshots deduplicate source bytes without losing timestamps or replacing files', () => withTempWorkspace(async root => {
  const output = { frames: [frame, { ...frame, timestamp_seconds: 2 }] }
  const preview = await saveNativeVideoPreview(root, output, signal)
  assert.deepEqual(preview, { frames: [{ time: 1.125, path }, { time: 2, path }] })
  const file = join(root, path)
  assert.equal(await readFile(file, 'base64'), jpeg)
  const before = await lstat(file)
  assert.deepEqual(await saveNativeVideoPreview(root, output, signal), preview)
  assert.equal((await lstat(file)).ino, before.ino)
  assert.equal((await readdir(join(root, 'uploads/native-video'))).length, 1)
  await writeFile(file, 'existing')
  assert.deepEqual(await saveNativeVideoPreview(root, output, signal), {})
  assert.equal(await readFile(file, 'utf8'), 'existing')
}))

test('invalid or cancelled native reads create no snapshots', () => withTempWorkspace(async root => {
  const frames = [null, { ...frame, timestamp_seconds: NaN }, { ...frame, timestamp_seconds: -1 },
    ...['https://example.org', 'data:image/png;base64,' + jpeg, frame.image_url + '=', 'data:image/jpeg;base64,YQ=='].map(image_url => ({ ...frame, image_url }))]
  const audio = { start_seconds: 0, audio_url: 'data:audio/wav;base64,' + jpeg }
  assert.deepEqual(await saveNativeVideoPreview(root, { frames, audio }, signal), {})
  await assert.rejects(saveNativeVideoPreview(root, { frames: [frame] }, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(await readdir(root), [])
}))

test('native preview storage rejects linked session, upload and preview directories', () => withTempWorkspace(async root => {
  const outside = join(root, 'outside')
  await mkdir(outside)
  for (const [i, part] of ['', 'uploads', 'uploads/native-video'].entries()) {
    const session = join(root, `session${i}`)
    if (i) await mkdir(i === 1 ? session : join(session, 'uploads'), { recursive: true })
    await symlink(outside, join(session, part), 'junction')
    assert.deepEqual(await saveNativeVideoPreview(session, { frames: [frame] }, signal), {})
    assert.equal(await resolveNativeVideoPreview(session, path), null)
    assert.deepEqual(await readdir(outside), [])
  }
}))
