import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ChatMessage } from '../providers/provider.ts'
import { readImage } from '../utils/image-input.ts'
import { resolveOutputDirectory } from '../utils/output-spill.ts'
import { IMAGE_SNAPSHOT_HEADER, saveImageSnapshot, writeSnapshot } from './tool-images.ts'

export const RECOVERY_IMAGES = 'v:output/images/'
const limit = 64
const indexId = (body: string) => createHash('sha256').update(body).digest('hex').slice(0, 16)

/** A recovery owns a stable, newest-first index even after another segment starts. */
export async function retainRecoveryImages(home: string, sessionId: string, messages: ChatMessage[], signal: AbortSignal) {
  const candidates = messages.flatMap((message, i) => !Array.isArray(message.content) ? [] :
    message.content.flatMap((part, j) => part.type === 'image_url' && !part.displayOnly && /^data:image\//i.test(part.image_url.url)
      ? [{ part, message, position: `message ${i + 1}, part ${j + 1}` }] : []))
  const selected = candidates.slice(-limit).reverse()
  const entries = new Map<string, string>()
  let failed = 0
  let index: string | undefined
  if (selected.length) {
    try {
      const root = await resolveOutputDirectory(home, sessionId, true)
      for (const { part, message, position } of selected) {
        signal.throwIfAborted()
        try {
          const { path, width, height } = await saveImageSnapshot(root, part.image_url.url, signal)
          const file = basename(path)
          if (entries.has(file)) continue
          const source = message.role === 'tool'
            ? `tool ${message.name ?? 'unknown'} ${message.tool_call_id ?? ''}` : message.role
          entries.set(file, `${position} · ${width}x${height} · ${source.replace(/[^\w.:-]+/g, ' ').slice(0, 96)}`)
        } catch {
          signal.throwIfAborted()
          failed++ // Malformed historical images must not prevent text recovery.
        }
      }
      if (entries.size) {
        const body = JSON.stringify([...entries])
        const id = indexId(body)
        await writeSnapshot(join(root, `${id}.json`), Buffer.from(body), signal)
        index = RECOVERY_IMAGES + id
      }
    } catch {
      signal.throwIfAborted()
      if (!entries.size) failed = selected.length
    }
  }
  return { index, saved: entries.size, failed, omitted: candidates.length - selected.length }
}

/** Resolve only session-owned references, never arbitrary paths supplied by an index. */
export async function readRecoveryImages(home: string, sessionId: string, path: string, signal: AbortSignal) {
  const match = /^([0-9a-f]{16})(?:\/([1-9]\d?))?$/.exec(path.slice(RECOVERY_IMAGES.length))
  if (!match) throw new Error('Use the exact recovery image index or image reference.')
  const root = await resolveOutputDirectory(home, sessionId, false)
  const manifest = join(root, `${match[1]}.json`)
  const stat = await lstat(manifest)
  if (!stat.isFile() || stat.size > 32_768) throw new Error('Invalid recovery image index.')
  const body = await readFile(manifest, { encoding: 'utf8', signal })
  if (indexId(body) !== match[1]) throw new Error('Recovery index no longer matches its snapshot.')
  const entries: unknown = JSON.parse(body)
  if (!Array.isArray(entries) || entries.length > limit || entries.some(row => !Array.isArray(row)
    || typeof row[0] !== 'string' || !/^[a-f0-9]{64}\.(png|jpeg|gif|webp)$/.test(row[0])
    || typeof row[1] !== 'string' || !/^[\w .:,·-]{1,192}$/.test(row[1]))) throw new Error('Invalid recovery image index.')
  if (!match[2]) return entries.map(([, label], i) => `${path}/${i + 1} · ${label}`).join('\n')
  const entry = entries[Number(match[2]) - 1]
  if (!entry) throw new Error('Unknown recovery image number.')
  const file = join(root, entry[0])
  if (!(await lstat(file)).isFile()) throw new Error('Invalid recovery image file.')
  const image = await readImage(file, signal)
  const url = image.part.image_url.url
  const digest = createHash('sha256').update(url.slice(url.indexOf(',') + 1), 'base64').digest('hex')
  if (!entry[0].startsWith(digest)) throw new Error('Recovery image no longer matches its snapshot.')
  return image
}

/** Omit the host-generated path footer from the synthesis input, never from history. */
export function recoveryTranscript(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(message => {
    if (message.role !== 'tool' || !Array.isArray(message.content)) return message
    const last = message.content.at(-1)
    return last?.type === 'text' && last.text.startsWith(IMAGE_SNAPSHOT_HEADER) && message.content.some(p => p.type === 'image_url')
      ? { ...message, content: message.content.slice(0, -1) } : message
  })
}
