import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { resolveNativeVideoPreview } from './native-video-preview.ts'

const path = `uploads/native-video/${'a'.repeat(64)}.jpeg`

test('legacy video previews resolve only regular files under the original session', () => withTempWorkspace(async root => {
  await mkdir(join(root, 'uploads/native-video'), { recursive: true })
  assert.equal(await resolveNativeVideoPreview(root, path), null)
  await writeFile(join(root, path), 'legacy')
  assert.equal(await resolveNativeVideoPreview(root, path), join(root, path))
  assert.equal(await resolveNativeVideoPreview(root, `../${path}`), null)
  assert.equal(await resolveNativeVideoPreview(root, path.replace('.jpeg', '.txt')), null)
}))

test('legacy video previews reject linked session, upload and preview directories', () => withTempWorkspace(async root => {
  for (const [i, part] of ['', 'uploads', 'uploads/native-video'].entries()) {
    const session = join(root, `session${i}`)
    const outside = join(root, `outside${i}`)
    if (i) await mkdir(i === 1 ? session : join(session, 'uploads'), { recursive: true })
    await mkdir(outside)
    await symlink(outside, join(session, part), 'junction')
    await mkdir(join(session, 'uploads/native-video'), { recursive: true })
    await writeFile(join(session, path), 'outside')
    assert.equal(await resolveNativeVideoPreview(session, path), null)
  }
}))
