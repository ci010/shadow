import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'

const PAGE = 128
export const COPILOT_CHUNK = 192 * 1024
const segment = z.string().min(1).max(255).refine(s => !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(s)
  && !/[. ]$/.test(s) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))
const path = z.string().max(4096)
export const copilotArgs = z.discriminatedUnion('action', [
  z.object({ action: z.literal('scan'), path, after: segment.optional() }).strict(),
  z.object({ action: z.literal('read'), path, key: segment, name: z.enum(['events.jsonl', 'workspace.yaml']),
    offset: z.number().int().nonnegative().safe() }).strict(),
])
export const scanPage = z.object({
  keys: z.array(z.object({ key: segment, log: z.boolean(), workspace: z.boolean() }).strict()).max(PAGE),
  indexPresent: z.boolean(), next: segment.optional(),
}).strict()
export const readPage = z.object({
  version: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().nonnegative().safe(),
  offset: z.number().int().nonnegative().safe(), data: z.string().max(COPILOT_CHUNK * 4 / 3),
}).strict()

async function directory(root: string, part: string) {
  const target = join(root, segment.parse(part))
  if (!(await lstat(target)).isDirectory() || await realpath(target) !== target) throw new Error('Invalid Copilot directory')
  return target
}

async function resolveDirectory(home: string, value: string) {
  if (!isAbsolute(home)) throw new Error('Missing device home')
  const root = await realpath(home)
  let current = root
  const parts = (value || '.copilot/session-state').split(/[\\/]/)
  if (parts[0] === '~' || parts[0] === '.') parts.shift()
  if (parts.at(-1) === '') parts.pop()
  for (const part of parts) current = await directory(current, part)
  return { root, current }
}

async function regular(path: string) {
  try {
    const info = await lstat(path, { bigint: true })
    if (info.isFile() && info.nlink === 1n && await realpath(path) === path) return info
    return null
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

function version(info: BigIntStats) {
  return createHash('sha256').update(`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`).digest('hex')
}

/** Both local and opted-in Child reads use the same narrow operation. No file
 * descriptors survive a request, and later chunks must match the initial file. */
export async function executeCopilotRead(home: string, input: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  const args = copilotArgs.parse(input)
  const { root, current } = await resolveDirectory(home, args.path)
  if (args.action === 'scan') {
    const entries = (await readdir(current, { withFileTypes: true }))
      .filter(d => d.isDirectory() && (!args.after || d.name > args.after) && segment.safeParse(d.name).success)
      .map(d => d.name).sort()
    const keys = []
    for (const key of entries) {
      if (keys.length === PAGE) break
      signal.throwIfAborted()
      const dir = await directory(current, key)
      const log = !!await regular(join(dir, 'events.jsonl'))
      const workspace = !!await regular(join(dir, 'workspace.yaml'))
      // Count incomplete session folders too, but do not expose unrelated home
      // directories when a custom path points outside a session-state tree.
      if (log || workspace || (basename(current) === 'session-state' && (await readdir(dir)).length)) {
        keys.push({ key, log, workspace })
      }
    }
    const indexPresent = current !== root && !!await regular(join(dirname(current), 'session-store.db'))
    return { keys, indexPresent, next: keys.length === PAGE ? keys.at(-1)?.key : undefined }
  }
  const file = join(await directory(current, args.key), args.name)
  const expected = await regular(file)
  if (expected === undefined && args.name === 'workspace.yaml' && !args.offset) {
    return { version: '0'.repeat(64), offset: 0, size: 0, data: '' }
  }
  if (!expected || expected.size > BigInt(Number.MAX_SAFE_INTEGER) || args.offset > expected.size) throw new Error('Invalid Copilot source')
  const size = Number(expected.size)
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const identity = version(expected)
    if (identity !== version(await handle.stat({ bigint: true })) || await realpath(file) !== file) throw new Error('Copilot source replaced')
    const bytes = Buffer.alloc(Math.min(COPILOT_CHUNK, size - args.offset))
    let used = 0
    while (used < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, args.offset + used)
      if (!bytesRead) throw new Error('Unexpected end of Copilot source')
      used += bytesRead
    }
    if (identity !== version(await handle.stat({ bigint: true }))) throw new Error('Copilot source changed')
    return { version: identity, size, offset: args.offset, data: bytes.toString('base64') }
  } finally { await handle.close() }
}
