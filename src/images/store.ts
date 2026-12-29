import { randomUUID } from 'node:crypto'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ImageUsage } from '../providers/image-request.ts'

// The logical session owns this sidecar, independently of chat history compaction,
// physical segments, selected workspaces and the JSONL/SQLite history backend.
const MAX_METADATA = 16 * 1024 * 1024
const id = z.string().regex(/^(is|gen)_[0-9a-f]{32}$/)
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const text = z.string().max(128_000)
const usage = z.object({ inputTokens: z.number().int().nonnegative().optional(), outputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional() }) satisfies z.ZodType<ImageUsage>
const generation = z.object({
  id, admission: hash, parent: id.optional(), rerollOf: id.optional(),
  provider: z.string().max(128), model: z.string().max(160), operation: z.enum(['generate', 'edit']),
  prompt: text, instructions: text, effectivePrompt: text,
  // The input of an edit is immutable. A reroll reuses this, not its predecessor's output.
  source: hash.optional(), asset: hash.optional(), usage: usage.optional(),
  status: z.enum(['running', 'completed', 'unknown', 'failed']), createdAt: z.number(), finishedAt: z.number().optional(),
})
const session = z.object({
  id, title: z.string().max(160), createdAt: z.number(), selected: id.optional(),
  instructions: text, generations: z.array(generation),
})
const manifest = z.object({ version: z.literal(1), owner: z.string(), project: z.string(), sessions: z.array(session) })
export type ImageSession = z.infer<typeof session>
export type Generation = z.infer<typeof generation>
export type ImageBook = z.infer<typeof manifest>
export function newId(prefix: 'is' | 'gen') { return `${prefix}_${randomUUID().replaceAll('-', '')}` }
export class ImageInputError extends Error {}

// One Main process owns a logical session. Reject parallel mutations rather than
// queuing another potentially paid call. No locks or open handles survive a restart.
const active = new Set<string>()
export async function withImageBook<T>(dir: string, owner: string, project: string,
  use: (book: ImageBook, save: () => Promise<void>) => Promise<T>): Promise<T> {
  if (active.has(dir)) throw new ImageInputError('An image operation is in progress in this conversation.')
  active.add(dir)
  const path = join(dir, 'image-sessions.json')
  try {
    let book: ImageBook = { version: 1, owner, project, sessions: [] }
    const stat = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (stat) {
      if (!stat.isFile() || stat.size > MAX_METADATA || stat.nlink !== 1) throw new ImageInputError('Invalid image history file.')
      const handle = await open(path, 'r')
      try {
        const current = await handle.stat()
        if (stat.ino !== current.ino || stat.dev !== current.dev) throw new ImageInputError('Image history changed during read.')
        book = manifest.parse(JSON.parse(await handle.readFile('utf8')))
      } finally { await handle.close() }
      if (book.owner !== owner || book.project !== project) throw new ImageInputError('Image history belongs to another conversation.')
      // A crash after dispatch is not evidence the provider did nothing.
      for (const s of book.sessions) for (const g of s.generations) if (g.status === 'running') g.status = 'unknown'
    }
    const save = async () => {
      const json = JSON.stringify(book)
      if (Buffer.byteLength(json) > MAX_METADATA) throw new ImageInputError('Image history full; start a new conversation.')
      const tmp = `${path}.${randomUUID()}.tmp`
      const handle = await open(tmp, 'wx', 0o600)
      try {
        try { await handle.writeFile(json); await handle.sync() } finally { await handle.close() }
        await rename(tmp, path)
      } catch (error) { await rm(tmp, { force: true }).catch(() => {}); throw error }
    }
    return await use(book, save)
  } finally { active.delete(dir) }
}
