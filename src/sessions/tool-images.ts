import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ContentPart } from '../providers/provider.ts'
import { validatedImageFromDataUrl } from '../utils/image-input.ts'

export const IMAGE_SNAPSHOT_HEADER = '\nImage snapshots (read these paths to view the same images again):\n'

/** Small live events point at immutable private uploads; history retains the image bytes. */
export async function saveToolImages(sessionDataDir: string, content: ContentPart[], signal: AbortSignal): Promise<string[]> {
  const paths: string[] = []
  for (const part of content) {
    if (part.type !== 'image_url') continue
    signal.throwIfAborted()
    const root = join(sessionDataDir, 'uploads', 'tool-images')
    await mkdir(root, { recursive: true })
    paths.push((await saveImageSnapshot(root, part.image_url.url, signal)).path)
  }
  return paths
}

export async function saveImageSnapshot(root: string, dataUrl: string, signal: AbortSignal) {
  const { part, width, height, mime } = validatedImageFromDataUrl(dataUrl)
  const url = part.image_url.url
  const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
  const path = join(root, `${createHash('sha256').update(bytes).digest('hex')}.${mime.slice('image/'.length)}`)
  await writeSnapshot(path, bytes, signal)
  return { path, width, height }
}

export async function writeSnapshot(path: string, bytes: Buffer, signal: AbortSignal) {
  try { await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal }) }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size !== bytes.length || !(await readFile(path, { signal })).equals(bytes)) {
      throw new Error('Saved snapshot does not match its content identity.')
    }
  }
}
