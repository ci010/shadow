import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { isAlias, isMap, isNode, parseDocument, visit } from 'yaml'
import { projectDataPaths } from '../utils/data-paths.ts'
import { parseCopilot } from './copilot.ts'

const PAGE = 64 * 1024
const PROJECTION_LIMIT = 8 * 1024 * 1024
const SCAN_LINE_LIMIT = 256 * 1024

type Projection = ReturnType<typeof parseCopilot>
type Options = { partial?: boolean; sourceKey?: string; workspaceYaml?: string; signal: AbortSignal }

export function initSource(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS copilot_source_pages (
    project_id TEXT NOT NULL, import_id TEXT NOT NULL, page INTEGER NOT NULL,
    start_line INTEGER NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY (project_id, import_id, page)
  ) WITHOUT ROWID`)
}

export function deleteSource(db: DatabaseSync, projectId: string, id: string) {
  db.prepare('DELETE FROM copilot_source_pages WHERE project_id=? AND import_id=?').run(projectId, id)
}

// The first page that starts on the requested line can already be a
// continuation. Inspect its predecessor to find the actual beginning.
export function pageForLine(db: DatabaseSync, projectId: string, id: string, line: number) {
  if (line === 1) return 1
  const row = db.prepare(`SELECT page, start_line, body FROM copilot_source_pages
    WHERE project_id=? AND import_id=? AND start_line<? ORDER BY page DESC LIMIT 1`).get(projectId, id, line)
  if (!row) return 1
  const bytes = row.body as Uint8Array
  let current = Number(row.start_line)
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10 && ++current === line && i + 1 < bytes.length) return Number(row.page)
  }
  return Number(row.page) + 1
}

export function readSource(db: DatabaseSync, projectId: string, id: string, page: number) {
  if (!Number.isSafeInteger(page) || page < 1) return undefined
  const row = db.prepare(`SELECT start_line, body,
    (SELECT MAX(page) FROM copilot_source_pages WHERE project_id=? AND import_id=?) AS pages
    FROM copilot_source_pages WHERE project_id=? AND import_id=? AND page=?`).get(projectId, id, projectId, id, page)
  if (!row) return undefined
  return { text: Buffer.from(row.body as Uint8Array).toString(), startLine: Number(row.start_line), pages: Number(row.pages) }
}

// Re-read the staged file inside the caller's transaction. UTF-8 was validated
// during staging. Keep BOMs and NULs, including at page boundaries.
async function persistPages(db: DatabaseSync, projectId: string, id: string, fd: number, size: number, signal: AbortSignal) {
  const insert = db.prepare('INSERT INTO copilot_source_pages (project_id,import_id,page,start_line,body) VALUES (?,?,?,?,?)')
  const chunk = Buffer.alloc(PAGE)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let offset = 0, page = 0, line = 1
  do {
    signal.throwIfAborted()
    if (page && page % 64 === 0) await setImmediate(undefined, { signal })
    const length = readSync(fd, chunk, 0, Math.min(size - offset, PAGE), offset)
    if (!length && offset < size) throw new Error('Unexpected end of staged source')
    offset += length
    const text = decoder.decode(chunk.subarray(0, length), { stream: offset < size })
    insert.run(projectId, id, ++page, line, Buffer.from(text))
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) line++
  } while (offset < size)
}

function field(value: unknown, limit = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) return undefined
  return value
}

// Read scalar hints, never resolve paths or materialize arbitrary YAML objects.
function workspaceHints(text: string) {
  if (Buffer.byteLength(text) > PAGE) throw new Error('oversized metadata')
  const doc = parseDocument(text, { schema: 'core', resolveKnownTags: false, prettyErrors: false })
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) throw new Error('invalid metadata')
  visit(doc, (_, node) => {
    if (isAlias(node) || (isNode(node) && (node.anchor || node.tag))) throw new Error('unsupported YAML')
  })
  const get = (key: string, limit?: number) => {
    if (!doc.has(key)) return undefined
    const value = field(doc.get(key), limit)
    if (!value) throw new Error('invalid metadata field')
    return value
  }
  return { folder: get('cwd') ?? get('git_root'), id: get('id', 512) }
}

/** Bounded independent scan: even when the full projection fails, preserve
 * a small tail of messages with real source line numbers for handoff. */
class SourceScan {
  private folder?: string
  private sessionId?: string
  private folderConflict = false
  private idConflict = false
  private warning = false
  private tail: { line: number; row: string; clipped: boolean }[] = []
  private pending = ''
  private oversized = false
  private turns?: number
  private lines = 0
  private records = 0

  constructor(yaml?: string) {
    if (yaml !== undefined) {
      try {
        const hints = workspaceHints(yaml)
        this.folder = hints.folder
        this.sessionId = hints.id
      } catch {
        this.warning = true
      }
    }
  }

  feed(text: string) {
    let start = 0
    while (start < text.length) {
      const end = text.indexOf('\n', start)
      const piece = text.slice(start, end < 0 ? text.length : end)
      if (this.pending.length + piece.length > SCAN_LINE_LIMIT) this.oversized = true
      if (!this.oversized) this.pending += piece
      if (end < 0) return
      this.consume()
      start = end + 1
    }
  }

  private consume() {
    this.lines++
    const raw = this.pending.trim()
    this.pending = ''
    if (this.oversized) {
      this.oversized = false
      this.records++
      return
    }
    if (!raw) return
    this.records++
    let row
    try { row = JSON.parse(raw) } catch { return }
    if (!row?.data || row.checkpoint === true) return
    const { type, data } = row
    // github/copilot-sdk StartEvent, not tool arguments or context changes.
    if (type === 'session.start') {
      if (this.lines === 1 && Number.isSafeInteger(data.indexTurns) && data.indexTurns > 0) this.turns = data.indexTurns
      const folder = field(data.context?.cwd)
      const id = field(data.sessionId, 512)
      if (folder && this.folder && this.folder !== folder) this.folderConflict = true
      if (id && this.sessionId && this.sessionId !== id) this.idConflict = true
      this.folder ??= folder
      this.sessionId ??= id
    } else if ((type === 'user.message' || type === 'assistant.message') && typeof data.content === 'string' && data.content.trim()) {
      // Strip tool requests, but keep parseCopilot's generated-prompt filters.
      if (type === 'user.message' && (data.isAutopilotContinuation === true || /^(skill-|agent-|system$)/i.test(typeof data.source === 'string' ? data.source : ''))) return
      const content = data.content.length <= 4096 ? data.content : data.content.slice(0, 4095).replace(/[\uD800-\uDBFF]$/, '') + '…'
      this.tail.push({ line: this.lines, clipped: content !== data.content, row: JSON.stringify({ type, data: { content } }) })
      if (this.tail.length > 16) this.tail.shift()
    }
  }

  finish() {
    if (this.pending || this.oversized) this.consume()
    return {
      sourceLines: this.lines,
      indexTurns: this.turns,
      sourceFolder: this.folderConflict ? undefined : this.folder,
      folderConflict: this.folderConflict || undefined,
      sourceSessionId: this.idConflict ? undefined : this.sessionId,
      metadataWarning: this.warning || this.idConflict || undefined,
    }
  }

  fallback(): Projection {
    const result = this.tail.length ? parseCopilot(this.tail.map(item => item.row).join('\n'))
      : { title: 'events.jsonl', events: [], skipped: 0, truncated: 0, incomplete: 0 }
    result.events.forEach((event, index) => { event.line = this.tail[index].line })
    result.skipped = this.records - result.events.length
    result.truncated = this.tail.filter(item => item.clipped).length
    return result
  }
}

async function ingest(stream: ReadableStream<Uint8Array>, fd: number, projectId: string, opts: Options) {
  const { sourceKey, signal } = opts
  const identity = createHash('sha256').update(projectId).update('\0')
  // Domain separation: 0xff cannot begin a valid UTF-8 single-file upload.
  if (sourceKey !== undefined) identity.update(Buffer.from([opts.partial ? 254 : 255])).update(JSON.stringify([sourceKey, opts.workspaceYaml])).update('\0')
  const hash = createHash('sha256')
  const scan = new SourceScan(opts.workspaceYaml)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const buffer = Buffer.alloc(PAGE)
  let used = 0, sourceBytes = 0
  let full: string | undefined = ''
  function flush(final: boolean) {
    const chunk = buffer.subarray(0, used)
    let text: string
    try { text = decoder.decode(chunk, { stream: !final }) } catch { throw new Error('unsupported_format') }
    for (let pos = 0; pos < used;) {
      const n = writeSync(fd, chunk, pos, used - pos)
      if (!n) throw new Error('Failed to stage source')
      pos += n
    }
    hash.update(chunk)
    identity.update(chunk)
    sourceBytes += used
    used = 0
    full = sourceBytes > PROJECTION_LIMIT ? undefined : full + text
    scan.feed(text)
  }
  const reader = stream.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      for (let pos = 0; pos < value.length;) {
        const n = Math.min(PAGE - used, value.length - pos)
        buffer.set(value.subarray(pos, pos + n), used)
        pos += n
        used += n
        if (used === PAGE) {
          flush(false)
          if (sourceBytes % (16 * PAGE) === 0) await setImmediate(undefined, { signal })
        }
      }
    }
    flush(true)
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  const metadata = scan.finish()
  let projection: Projection | undefined
  if (full !== undefined) {
    try { projection = parseCopilot(full) } catch (error) {
      if (!(error instanceof Error && ['too_large', 'unsupported_format'].includes(error.message))) throw error
    }
  }
  return {
    id: identity.digest('hex'), projection: projection ?? scan.fallback(),
    info: { ...metadata, sourceKey, sourceBytes, rawHash: hash.digest('hex'), rawOnly: !projection },
  }
}

export async function stageSource(home: string, projectId: string, stream: ReadableStream<Uint8Array>, opts: Options) {
  opts.signal.throwIfAborted()
  const dir = projectDataPaths(home).tmp
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `copilot-${randomUUID()}.tmp`)
  const fd = openSync(path, 'wx+', 0o600)
  let disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    try { closeSync(fd) } finally { unlinkSync(path) }
  }
  try {
    const result = await ingest(stream, fd, projectId, opts)
    return {
      ...result, dispose,
      persist(db: DatabaseSync) {
        if (disposed) throw new Error('Disposed staged source')
        return persistPages(db, projectId, result.id, fd, result.info.sourceBytes, opts.signal)
      },
    }
  } catch (error) {
    dispose()
    throw error
  }
}
