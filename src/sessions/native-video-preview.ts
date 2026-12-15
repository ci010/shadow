import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { mediaLimits } from '../providers/native-media.ts'
import { imageFromBytes } from '../utils/image-input.ts'
import { hasMediaHeader } from '../utils/private-media-upload.ts'

type Snapshot = { time: number; path: string }
type Preview = { frames?: Snapshot[]; audio?: Snapshot }
const folder = 'uploads/native-video'

// Check each directory before descending, including the managed workdirs root.
async function checkDirectories(root: string, create: boolean) {
  for (const part of [dirname(root), root, join(root, 'uploads'), join(root, folder)]) {
    if (create) {
      try { await mkdir(part, { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    if (!(await lstat(part)).isDirectory()) throw new Error('Invalid preview directory')
  }
}

/** Only generated relative names are Main-private previews, never Child paths. */
export async function resolveNativeVideoPreview(root: string, path: string): Promise<string | null> {
  if (!/^uploads\/native-video\/[a-f0-9]{64}\.(?:jpeg|png|wav)$/.test(path)) return null
  try {
    await checkDirectories(root, false)
    const target = join(root, path)
    const info = await lstat(target)
    return info.isFile() && info.nlink === 1 && info.size && info.size <= mediaLimits.replyBytes ? target : null
  } catch { return null }
}

async function matchesExisting(target: string, bytes: Buffer) {
  let info
  try { info = await lstat(target) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!info.isFile() || info.nlink !== 1 || info.size !== bytes.length) return false
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await file.stat()
    if (opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== bytes.length) return false
    const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes.length))
    return bytesRead === bytes.length && bytes.equals(buffer)
  } finally { await file.close() }
}

// Publish a complete file without replacing an existing entry, including a link.
async function publish(root: string, path: string, bytes: Buffer, signal: AbortSignal) {
  await checkDirectories(root, true)
  const target = join(root, path)
  const existing = await matchesExisting(target, bytes)
  if (existing !== undefined) return existing
  const temp = join(root, folder, `.tmp-${randomUUID()}`)
  signal.throwIfAborted()
  const file = await open(temp, 'wx', 0o600)
  try {
    try { await file.writeFile(bytes, { signal }) } finally { await file.close() }
    signal.throwIfAborted()
    try { await link(temp, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return await matchesExisting(target, bytes)
    }
    return true
  } finally { await unlink(temp) }
}

/** Best-effort persistence of a validated native read, not the source video or replay payload. */
export async function saveNativeVideoPreview(sessionDataDir: string, output: unknown, signal: AbortSignal): Promise<Preview> {
  signal.throwIfAborted()
  const result: Preview = {}
  if (!output || typeof output !== 'object') return result
  const saved = new Set<string>()
  async function save(time: unknown, url: unknown, audio: boolean): Promise<Snapshot | undefined> {
    signal.throwIfAborted()
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > mediaLimits.maxSeconds ||
      typeof url !== 'string' || url.length > mediaLimits.replyBytes) return
    try {
      const match = (audio ? /^data:audio\/(wav);base64,/ : /^data:image\/(jpeg|png);base64,/).exec(url)
      if (!match) return
      const encoded = url.slice(match[0].length)
      const bytes = Buffer.from(encoded, 'base64')
      if (audio) {
        if (bytes.length <= 44 || !hasMediaHeader('preview.wav', bytes) || bytes.toString('base64') !== encoded) return
      } else if (imageFromBytes(bytes, `image/${match[1]}`).part.image_url.url !== url) return
      const path = `${folder}/${createHash('sha256').update(bytes).digest('hex')}.${match[1]}`
      if (!saved.has(path) && !await publish(sessionDataDir, path, bytes, signal)) return
      saved.add(path)
      return { time, path }
    } catch { signal.throwIfAborted() }
  }
  if ('frames' in output && Array.isArray(output.frames) && output.frames.length <= mediaLimits.frames) {
    for (const frame of output.frames) {
      const snapshot = await save(frame?.timestamp_seconds, frame?.image_url, false)
      if (snapshot) (result.frames ??= []).push(snapshot)
    }
  }
  if ('audio' in output && output.audio && typeof output.audio === 'object' && 'start_seconds' in output.audio && 'audio_url' in output.audio) {
    const snapshot = await save(output.audio.start_seconds, output.audio.audio_url, true)
    if (snapshot) result.audio = snapshot
  }
  signal.throwIfAborted()
  return result
}
