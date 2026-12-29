import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import type { ContentPart } from '../providers/provider.ts'
import { MAX_IMAGE_BYTES, validatedImageFromDataUrl } from '../utils/image-input.ts'

export const IMAGE_SNAPSHOT_HEADER = '\nImage snapshots (read these paths to view the same images again):\n'

/** Only the host supplies the session root. Check each directory before descending. */
export async function sessionImageDirectory(dir: string, components: string[], create = false) {
  if (!isAbsolute(dir)) throw new Error('Expected an absolute session data directory.')
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid session data directory.')
  let path = await realpath(dir)
  for (const name of components) {
    if (!name || name === '.' || name === '..' || /[\\/:\0]|[. ]$/.test(name)) throw new Error('Invalid image directory.')
    path = join(path, name)
    if (create) {
      try { await mkdir(path, { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) throw new Error('Invalid image directory.')
  }
  return path
}

/** Small live events point at immutable private uploads; history retains the image bytes. */
export async function saveToolImages(sessionDataDir: string, content: ContentPart[], signal: AbortSignal): Promise<string[]> {
  const paths: string[] = []
  let root: string | undefined
  for (const part of content) {
    if (part.type !== 'image_url') continue
    signal.throwIfAborted()
    root ??= await sessionImageDirectory(sessionDataDir, ['uploads', 'tool-images'], true)
    paths.push((await saveImageSnapshot(root, part.image_url.url, signal)).path)
  }
  return paths
}

export async function saveImageSnapshot(root: string, dataUrl: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const { part, width, height, mime } = validatedImageFromDataUrl(dataUrl)
  const url = part.image_url.url
  const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
  const id = createHash('sha256').update(bytes).digest('hex')
  const path = join(root, `${id}.${mime.slice('image/'.length)}`)
  await writeSnapshot(path, bytes, signal)
  return { id, path, mime, width, height, bytes: bytes.length }
}

/** Bounded reads for both uploads and existing snapshots, including EEXIST checks. */
export async function readImageBytes(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_IMAGE_BYTES) {
    throw new Error('Expected a nonempty regular image file of at most 5 MiB.')
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await file.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino ||
      opened.size !== stat.size || relative(path, await realpath(path))) throw new Error('Invalid image path.')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null)
      if (!bytesRead) break
      offset += bytesRead
    }
    signal.throwIfAborted()
    if (offset !== stat.size) throw new Error('Image changed while reading.')
    return bytes.subarray(0, offset)
  } finally { await file.close() }
}

// Parallel tool calls may publish the same image. Never compare a partial write.
const writing = new Map<string, Promise<void>>()
export async function writeSnapshot(path: string, bytes: Buffer, signal: AbortSignal) {
  while (writing.has(path)) await writing.get(path)?.catch(() => {})
  signal.throwIfAborted()
  const pending = writeExclusive(path, bytes, signal)
  writing.set(path, pending)
  try { await pending } finally { writing.delete(path) }
}

async function writeExclusive(path: string, bytes: Buffer, signal: AbortSignal) {
  let file
  try { file = await open(path, 'wx', 0o600) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!(await readImageBytes(path, signal)).equals(bytes)) throw new Error('Saved snapshot does not match its content identity.')
    return
  }
  try {
    const created = await file.stat()
    const sameFile = async () => {
      const current = await lstat(path)
      return current.isFile() && current.nlink === 1 && current.dev === created.dev && current.ino === created.ino
        && !relative(path, await realpath(path))
    }
    if (!await sameFile()) throw new Error('Invalid snapshot path.')
    try {
      await file.writeFile(bytes, { signal })
      if (!await sameFile()) throw new Error('Snapshot changed during write.')
    } catch (error) {
      if (await sameFile()) await unlink(path)
      throw error
    }
  } finally { await file.close() }
}
