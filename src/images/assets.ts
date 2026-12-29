import { createHash } from 'node:crypto'
import { extname, isAbsolute, join, resolve, sep } from 'node:path'
import type { ImageContentPart } from '../providers/provider.ts'
import { readImageBytes, saveImageSnapshot, sessionImageDirectory } from '../sessions/tool-images.ts'
import { imageFromBytes } from '../utils/image-input.ts'

export type ImageAsset = { id: string; path: string; mime: string; width: number; height: number; bytes: number }

const snapshotDir = ['uploads', 'tool-images']
const extensions = ['png', 'jpeg', 'gif', 'webp']

export async function storeImage(dir: string, part: ImageContentPart, signal: AbortSignal): Promise<ImageAsset> {
  signal.throwIfAborted()
  const root = await sessionImageDirectory(dir, snapshotDir, true)
  return saveImageSnapshot(root, part.image_url.url, signal)
}

async function snapshot(root: string, id: string, suffix: string, signal: AbortSignal) {
  const path = join(root, `${id}.${suffix}`)
  const bytes = await readImageBytes(path, signal)
  if (createHash('sha256').update(bytes).digest('hex') !== id) throw new Error('Image snapshot hash mismatch.')
  const { mime, width, height } = imageFromBytes(bytes, `image/${suffix}`)
  return { asset: { id, path, mime, width, height, bytes: bytes.length }, bytes }
}

/** Resolve only in a host-selected Session Data Dir, never against cwd or a workdir. */
export async function loadImage(dir: string, ref: string, signal: AbortSignal): Promise<{ asset: ImageAsset; bytes: Buffer }> {
  signal.throwIfAborted()
  if (/^[a-f0-9]{64}$/.test(ref)) {
    const root = await sessionImageDirectory(dir, snapshotDir)
    for (const suffix of extensions) {
      try { return await snapshot(root, ref, suffix, signal) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    throw new Error('Unknown image ID in this session.')
  }

  const base = await sessionImageDirectory(dir, [])
  const invalid = () => new Error('Expected an image ID or a current-session uploads/ image path.')
  if (/[\x00-\x1f]/.test(ref) || ref.split(/[\\/]/).includes('..')) throw invalid()
  let name = sep === '\\' ? ref.replaceAll('/', sep) : ref
  if (isAbsolute(name)) {
    const prefix = [base, resolve(dir)].map(root => root + sep).find(root => name.startsWith(root))
    if (!prefix) throw invalid()
    name = name.slice(prefix.length)
  }
  const parts = name.split(sep)
  if (parts[0] !== 'uploads' || parts.length < 2 || parts.some(p => !p || /[\\:]|[. ]$/.test(p))) throw invalid()
  const file = parts.pop()!
  if (parts[1]?.toLowerCase() === 'tool-images') {
    const match = /^([a-f0-9]{64})\.(png|jpeg|gif|webp)$/.exec(file)
    if (!match || parts.length !== 2 || parts[1] !== 'tool-images') throw invalid()
    return snapshot(await sessionImageDirectory(base, snapshotDir), match[1], match[2], signal)
  }

  const suffix = extname(file).slice(1).toLowerCase()
  if (suffix !== 'jpg' && !extensions.includes(suffix)) throw invalid()
  const root = await sessionImageDirectory(base, parts)
  const bytes = await readImageBytes(join(root, file), signal)
  const { part } = imageFromBytes(bytes, `image/${suffix === 'jpg' ? 'jpeg' : suffix}`)
  return { asset: await storeImage(base, part, signal), bytes }
}
