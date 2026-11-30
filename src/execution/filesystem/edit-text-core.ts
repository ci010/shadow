import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, statSync } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { EDIT_TEXT_LIMIT } from './edit-text-contract.ts'
import { TextEditError, editConflict, type TextEditInput } from './edit-text-errors.ts'

function decode(bytes: Buffer): string {
  if (bytes.length > EDIT_TEXT_LIMIT) throw new TextEditError(413, 'File exceeds the 256 KiB source editor limit.')
  let content: string
  try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new TextEditError(415, 'The source editor requires valid UTF-8.') }
  // Monaco uses one newline convention per model. Never silently normalize a mixed file.
  const withoutCRLF = content.replaceAll('\r\n', '')
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(content) || withoutCRLF.includes('\r') ||
    (withoutCRLF.includes('\n') && content.includes('\r\n'))) {
    throw new TextEditError(415, 'The source editor cannot preserve this file’s control characters or line endings.')
  }
  return content
}

/** Only call in the dedicated process: cwd pins each ancestor while opening the next. */
function enterParent(base: string, path: string): string {
  if (!isAbsolute(base) || /[\\\0]/.test(base) || /[\\\0!:]/.test(path)) {
    throw new TextEditError(400, 'Invalid source file path.')
  }
  const parts = path.split('/')
  const root = base.split('/').filter(Boolean)
  if (parts.some(part => !part || part === '.' || part === '..') || root.some(part => part === '.' || part === '..')) {
    throw new TextEditError(400, 'Invalid source file path.')
  }
  const leaf = parts.pop()!
  process.chdir('/')
  for (const name of [...root, ...parts]) {
    let fd: number
    try { fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTDIR' || code === 'ELOOP') throw new TextEditError(400, 'Source editor does not follow directory aliases.')
      throw error
    }
    try {
      const expected = fstatSync(fd, { bigint: true })
      process.chdir(name)
      const actual = statSync('.', { bigint: true })
      // chdir has no O_NOFOLLOW. Do not touch the new cwd until identity matches.
      if (expected.dev !== actual.dev || expected.ino !== actual.ino) {
        throw new TextEditError(409, 'Source directory changed during traversal.')
      }
    } finally { closeSync(fd) }
  }
  return leaf
}

async function snapshot(target: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await lstat(target, { bigint: true })
  if (!entry.isFile() || entry.nlink !== 1n) throw new TextEditError(415, 'Only regular, non-linked files can be edited.')
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.ino !== entry.ino || before.dev !== entry.dev) throw editConflict()
    if (before.size > EDIT_TEXT_LIMIT) throw new TextEditError(413, 'File exceeds the 256 KiB source editor limit.')
    const buffer = Buffer.alloc(EDIT_TEXT_LIMIT + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      signal.throwIfAborted()
      if (!bytesRead) break
      length += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || after.size !== BigInt(length)) throw editConflict()
    const bytes = buffer.subarray(0, length)
    const content = decode(bytes)
    const version = createHash('sha256').update(`${after.dev}:${after.ino}:${after.mtimeNs}:${after.ctimeNs}:`).update(bytes).digest('hex')
    return { content, version, mode: Number(after.mode & 0o777n) }
  } finally { await file.close() }
}

/** All operations, including cleanup and post-save snapshot, use only leaf names
 * relative to the verified process cwd. Moving or aliasing the parent cannot
 * redirect them. External file-content changes still have no filesystem CAS. */
export async function runTextEdit(input: TextEditInput, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!['darwin', 'linux'].includes(process.platform) || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) {
    throw new TextEditError(501, 'Safe source editing is unavailable on this host platform.')
  }
  const target = enterParent(input.base, input.path)
  const current = await snapshot(target, signal)
  if (!input.edit) return { content: current.content, version: current.version }
  const { content, version } = input.edit
  const bytes = Buffer.from(content, 'utf8')
  if (decode(bytes) !== content) throw new TextEditError(415, 'The edited text is not valid Unicode.')
  if (current.version !== version) throw editConflict()
  if (current.content === content) return { version }
  const writable = await open(target, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  await writable.close()
  const temp = `.shadow-save-${randomUUID()}.tmp`
  let temporary = false
  try {
    signal.throwIfAborted()
    const file = await open(temp, 'wx', 0o600)
    temporary = true
    try {
      await file.writeFile(bytes, { signal })
      await file.chmod(current.mode)
      await file.sync()
    } finally { await file.close() }
    if ((await snapshot(target, signal)).version !== version) throw editConflict()
    signal.throwIfAborted()
    await rename(temp, target)
    temporary = false
    const saved = await snapshot(target, new AbortController().signal)
    if (saved.content !== content) throw editConflict()
    return { version: saved.version }
  } finally { if (temporary) await unlink(temp) }
}
