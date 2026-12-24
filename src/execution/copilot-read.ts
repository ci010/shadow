import { constants } from 'node:fs'
import { readIndex, regular, scanIndex, version } from './copilot-index.ts'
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
  z.object({ action: z.literal('read'), path, key: segment, name: z.enum(['events.jsonl', 'workspace.yaml', 'index.turns']),
    offset: z.number().int().nonnegative().safe() }).strict(),
])
export const scanPage = z.object({
  keys: z.array(z.object({ key: segment, log: z.boolean(), workspace: z.boolean(), partial: z.boolean().optional(),
    turns: z.number().int().positive().safe().optional() }).strict().refine(k => k.partial ? !k.log && !!k.turns : !k.turns)).max(PAGE),
  indexPresent: z.boolean(), indexWarning: z.boolean().optional(), next: segment.optional(),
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
  for (const [i, part] of parts.entries()) {
    try { current = await directory(current, part) } catch (error) {
      if (part !== 'session-state' || i !== parts.length - 1 || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { current: join(current, part), index: join(current, 'session-store.db'), missing: true }
    }
  }
  const index = current !== root && basename(current) === 'session-state' ? join(dirname(current), 'session-store.db') : undefined
  return { current, index, missing: false }
}

/** Both local and opted-in Child reads use the same narrow operation. No file
 * descriptors survive a request, and later chunks must match the initial file. */
export async function executeCopilotRead(home: string, input: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  const args = copilotArgs.parse(input)
  const { current, index, missing } = await resolveDirectory(home, args.path)
  if (args.action === 'scan') {
    let indexed: Map<string, number> | undefined
    let indexWarning = false
    if (index) {
      try { indexed = await scanIndex(index, signal) } catch {
        signal.throwIfAborted()
        indexWarning = true
      }
    }
    if (missing && !indexed && !indexWarning) throw new Error('Missing Copilot directory')
    const dirs = new Set(missing ? [] : (await readdir(current, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name))
    const entries = [...new Set([...dirs, ...indexed?.keys() ?? []])]
      .filter(key => (!args.after || key > args.after) && segment.safeParse(key).success).sort()
    const keys = []
    for (const key of entries) {
      if (keys.length === PAGE) break
      signal.throwIfAborted()
      const dir = dirs.has(key) ? await directory(current, key) : undefined
      const log = dir ? await regular(join(dir, 'events.jsonl')) : undefined
      const workspace = !!dir && !!await regular(join(dir, 'workspace.yaml'))
      const turns = indexed?.get(key)
      if (turns && !log?.size) keys.push({ key, log: false, workspace, partial: true, turns })
      else if (log || workspace || turns !== undefined || (index && dir && (await readdir(dir)).length)) {
        keys.push({ key, log: !!log, workspace })
      }
    }
    return { keys, indexPresent: !!indexed || indexWarning, indexWarning, next: keys.length === PAGE ? keys.at(-1)?.key : undefined }
  }
  if (args.name === 'index.turns') {
    if (!index) throw new Error('Invalid index path')
    // Recheck at read time, including imports submitted after a stale scan.
    if (!missing) {
      try {
        const dir = await directory(current, args.key)
        if ((await regular(join(dir, 'events.jsonl')))?.size) throw new Error('Prefer the original log; preview again')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return readIndex(index, args.key, args.offset, COPILOT_CHUNK, signal)
  }
  if (missing) throw new Error('Missing Copilot directory')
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
