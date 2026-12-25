import { setImmediate } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { clipCopilot, projectCopilotRow, type ImportedEvent } from './copilot.ts'

const PAGE = 20
const MAX_LINE = 16 * 1024 * 1024
const MAX_TEXT = 65_536

type IndexedEvent = ImportedEvent & { index: number }
type Row = Record<string, SQLOutputValue>

export function initTimeline(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS copilot_timelines (
    project_id TEXT NOT NULL, import_id TEXT NOT NULL, generation TEXT NOT NULL, total INTEGER NOT NULL,
    PRIMARY KEY(project_id, import_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS copilot_timeline_events (
    project_id TEXT NOT NULL, import_id TEXT NOT NULL, seq INTEGER NOT NULL, line INTEGER NOT NULL,
    kind TEXT NOT NULL, call_id TEXT, tool TEXT, status TEXT, body BLOB,
    PRIMARY KEY(project_id, import_id, seq)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS copilot_timeline_pairs
    ON copilot_timeline_events(project_id, import_id, call_id, kind) WHERE call_id IS NOT NULL`)
}

export function deleteTimeline(db: DatabaseSync, projectId: string, id: string) {
  db.prepare('DELETE FROM copilot_timeline_events WHERE project_id=? AND import_id=?').run(projectId, id)
  db.prepare('DELETE FROM copilot_timelines WHERE project_id=? AND import_id=?').run(projectId, id)
}

// Source pages are independently UTF-8 decodable. Discard the rest of an
// oversized line without losing the line number or interpreting its suffix.
export function* sourceLines(db: DatabaseSync, projectId: string, id: string) {
  const pages = db.prepare('SELECT body FROM copilot_source_pages WHERE project_id=? AND import_id=? ORDER BY page')
  let pending = '', size = 0
  for (const page of pages.iterate(projectId, id)) {
    const bytes = page.body as Uint8Array
    const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const stop = end < 0 ? chunk.length : end
      size += stop - start
      if (size <= MAX_LINE) pending += chunk.toString('utf8', start, stop)
      else pending = ''
      if (end < 0) break
      yield size > MAX_LINE ? undefined : pending
      pending = ''
      size = 0
      start = end + 1
    }
  }
  if (size) yield size > MAX_LINE ? undefined : pending
}

// JSON quoting preserves embedded NULs and lone surrogates across SQLite.
// An uncompressed string starts with a quote, unlike a Zstandard frame.
function encode(text: string) {
  if (!text) return null
  const raw = Buffer.from(JSON.stringify(text))
  return raw.length < 512 ? raw : zstdCompressSync(raw)
}

/** Caller owns the source and timeline replacement transaction. */
export async function buildTimeline(db: DatabaseSync, projectId: string, id: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  deleteTimeline(db, projectId, id)
  const insert = db.prepare('INSERT INTO copilot_timeline_events VALUES (?,?,?,?,?,?,?,?,?)')
  // Without statistics SQLite may choose a per-session primary-key scan on
  // every tool record, turning pair correlation into quadratic work.
  const pairs = 'copilot_timeline_events INDEXED BY copilot_timeline_pairs'
  const where = 'WHERE project_id=? AND import_id=? AND call_id=?'
  const pair = db.prepare(`SELECT kind, tool, status, body IS NULL AS empty FROM ${pairs} ${where}`)
  const setTool = db.prepare(`UPDATE ${pairs} SET tool=? ${where}`)
  const setStatus = db.prepare(`UPDATE ${pairs} SET status=? ${where} AND kind='call'`)
  const setArgs = db.prepare(`UPDATE ${pairs} SET body=? ${where} AND kind='call'`)
  let count = 0, skipped = 0, truncated = 0, incomplete = 0, line = 0
  let userTitle = '', assistantTitle = ''

  function body(text: string) {
    if (text.length > MAX_TEXT) truncated++
    return encode(clipCopilot(text, MAX_TEXT))
  }

  function add(event: ImportedEvent) {
    const { kind, text } = event
    if ((kind === 'user' && !userTitle) || (kind === 'assistant' && !assistantTitle)) {
      const title = clipCopilot(text.trim().replace(/\s+/g, ' '), 100)
      if (kind === 'user') userTitle = title
      else assistantTitle = title
    }
    const key = event.callId ? JSON.stringify(event.callId) : null
    let tool = event.tool ? JSON.stringify(event.tool) : null
    let status: string | null = event.status ?? null
    if (kind === 'call' || kind === 'result') {
      const rows = key ? pair.all(projectId, id, key) : [] // at most one request and one result
      const prior = rows.find(row => row.kind === kind)
      if (prior) {
        if (kind === 'call') {
          if (tool && !prior.tool) setTool.run(tool, projectId, id, key)
          if (text && prior.empty) setArgs.run(body(text), projectId, id, key)
        }
        return
      }
      const other = rows[0]
      incomplete += other ? -1 : 1
      if (kind === 'call') {
        status = other ? String(other.status) : 'missing'
        if (other && tool) setTool.run(tool, projectId, id, key)
      } else if (other) {
        tool = other.tool as string | null
        setStatus.run(status, projectId, id, key)
      }
    }
    insert.run(projectId, id, count++, line, kind, key, tool, status, body(text))
  }

  let deadline = performance.now() + 12
  for (const source of sourceLines(db, projectId, id)) {
    if (performance.now() >= deadline) {
      await setImmediate(undefined, { signal })
      deadline = performance.now() + 12
    }
    line++
    if (source === undefined) {
      skipped++
      truncated++
      continue
    }
    const raw = source.trim()
    if (!raw) continue
    let row: unknown
    try { row = JSON.parse(raw) } catch { skipped++; continue }
    const before = count
    projectCopilotRow(row, line, add, { onOversize: () => { truncated++ } })
    if (before === count) skipped++
  }
  db.prepare('INSERT INTO copilot_timelines VALUES (?,?,?,?)').run(projectId, id, randomUUID(), count)
  return { count, skipped, truncated, incomplete, title: userTitle || assistantTitle }
}

function decode(row: Row): IndexedEvent {
  const body = row.body as Uint8Array | null
  const event: IndexedEvent = {
    index: Number(row.seq), line: Number(row.line), kind: row.kind as ImportedEvent['kind'],
    text: body ? JSON.parse((body[0] === 34 ? Buffer.from(body) : zstdDecompressSync(body)).toString()) : '',
  }
  if (row.tool) event.tool = JSON.parse(String(row.tool))
  if (row.call_id) event.callId = JSON.parse(String(row.call_id))
  if (row.status) event.status = row.status as ImportedEvent['status']
  return event
}

// One bitmap per connection, never the event payloads. A generation stored in
// the transaction prevents reusing stale matches after a rollback or rebuild.
const searches = new WeakMap<DatabaseSync, { generation: string; query: string; bits: Uint8Array; total: number }>()

export async function readTimeline(db: DatabaseSync, projectId: string, id: string, page: number, query: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(page) || page < 1) return undefined
  const meta = db.prepare('SELECT total, generation FROM copilot_timelines WHERE project_id=? AND import_id=?').get(projectId, id)
  if (!meta) return undefined
  const count = Number(meta.total)
  const generation = String(meta.generation)
  const offset = (page - 1) * PAGE
  const select = 'SELECT * FROM copilot_timeline_events WHERE project_id=? AND import_id=?'
  const events: IndexedEvent[] = []
  const needle = query.trim().toLowerCase()
  if (!needle) {
    if (offset < count) {
      const rows = db.prepare(`${select} AND seq>=? ORDER BY seq LIMIT ?`).all(projectId, id, offset, PAGE)
      events.push(...rows.map(decode))
    }
    return { events, total: count }
  }
  const cached = searches.get(db)
  if (cached?.generation === generation && cached.query === needle) {
    const fetch = db.prepare(`${select} AND seq=?`)
    let seen = 0
    for (let i = 0; i < count && events.length < PAGE; i++) {
      if (cached.bits[i >> 3] & (1 << (i & 7)) && seen++ >= offset) events.push(decode(fetch.get(projectId, id, i)!))
    }
    return { events, total: cached.total }
  }
  const bits = new Uint8Array(Math.ceil(count / 8))
  let total = 0, deadline = performance.now() + 12
  for (const row of db.prepare(`${select} ORDER BY seq`).iterate(projectId, id)) {
    if (performance.now() >= deadline) {
      await setImmediate(undefined, { signal })
      deadline = performance.now() + 12
    }
    const event = decode(row)
    if (![event.text, event.tool, event.callId].some(value => value?.toLowerCase().includes(needle))) continue
    bits[event.index >> 3] |= 1 << (event.index & 7)
    if (total++ >= offset && events.length < PAGE) events.push(event)
  }
  searches.set(db, { generation, query: needle, bits, total })
  return { events, total }
}
