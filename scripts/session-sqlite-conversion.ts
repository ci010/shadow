import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { validateOwnership } from '../src/projects/ownership.ts'
import { readChannelSessionAliases } from '../src/sessions/channel-session-aliases.ts'
import { FreshAutomationStateStore, validateFreshAutomationState } from '../src/sessions/fresh-automation-state.ts'
import { parseWorkdirRef } from '../src/sessions/locality.ts'
import { retirementReceiptSchema } from '../src/sessions/retirement-contract.ts'
import { physicalSessionId } from '../src/sessions/session-identity.ts'
import { parseStoredSelfMetadata } from '../src/sessions/session-metadata.ts'
import type { SessionState } from '../src/sessions/session-store.ts'
import { SqliteSessionStore } from '../src/sessions/session-store-sqlite.ts'
import { assertSessionSchema, SqliteLogWriter } from '../src/sessions/sqlite-log.ts'
import { safeSessionId } from '../src/utils/paths.ts'

export interface SessionConversionStats {
  states: number
  logs: number
  records: number
  freshActive: number
  freshArchived: number
  coldArchived: number
  coldRecords: number
}

const FRESH = '.fresh-automation-v1-jsonl'
const TARGET_FRESH = '.fresh-automation-v1-sqlite'
const COLD = '.conversation-archive-v1'
const RECEIPT = '.channel-session-migration-v1.receipt'
const DB = 'archive.db'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function object(text: unknown, location: string): Record<string, unknown> {
  check(typeof text === 'string', `Missing JSON: ${location}`)
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error(`Malformed JSON: ${location}`) }
  check(value && typeof value === 'object' && !Array.isArray(value), `Expected JSON object: ${location}`)
  return value as Record<string, unknown>
}

// Record changes including new entries and WAL files; this is a consistency
// check for an offline store, not a writer lock.
async function inventory(root: string) {
  const files = new Map<string, string>()
  async function visit(subdir = '') {
    const directory = join(root, subdir)
    for (const name of (await readdir(directory)).sort()) {
      const key = join(subdir, name)
      const info = await lstat(join(root, key), { bigint: true })
      check(!info.isSymbolicLink(), `Unsupported symlink: ${key}`)
      if (info.isFile() && name === '.DS_Store') continue
      if (info.isDirectory()) {
        await visit(key) // accept nested empty directories, never follow symlinks
        continue
      }
      check(!subdir || subdir === FRESH || subdir === COLD, `Unsupported nonempty directory: ${subdir}`)
      check(info.isFile() && info.nlink === 1n, `Unsupported session store entry or hard link: ${key}`)
      files.set(key, `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`)
      if (subdir && [DB, DB + '-wal', DB + '-shm'].includes(name)) {
        // SQLite readOnly alone may write -shm. immutable never writes but ignores WAL frames.
        check(!name.endsWith('-wal') || info.size === 0n, `Nonempty WAL: ${key}; stop writers and checkpoint the archive before conversion`)
      } else {
        check(!subdir && (name === RECEIPT || name.endsWith('.jsonl')) ||
          subdir !== COLD && name.endsWith('.json'), `Unsupported or mixed session store entry: ${key}`)
      }
    }
    if (subdir && !files.has(join(subdir, DB))) {
      check(!files.has(join(subdir, DB + '-wal')) && !files.has(join(subdir, DB + '-shm')), `SQLite sidecar without ${subdir}/${DB}`)
    }
  }
  await visit()
  return files
}

function integrity(db: DatabaseSync, name: string) {
  check(db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok', `SQLite integrity check failed: ${name}`)
}

function immutable(path: string) {
  const db = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY')
    integrity(db, path)
    return db
  } catch (error) { db.close(); throw error }
}

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function copyVerified(from: string, to: string) {
  await copyFile(from, to, constants.COPYFILE_EXCL)
  await chmod(to, 0o600)
  check(await digest(from) === await digest(to), `File verification failed: ${to}`)
}

class Inventory {
  stats: SessionConversionStats = { states: 0, logs: 0, records: 0, freshActive: 0, freshArchived: 0, coldArchived: 0, coldRecords: 0 }
  ids = new Set<string>()
  segments = new Map<string, string>()
  cold = new Set<string>()
  private projectId?: string | null
  constructor(readonly files: Map<string, string>, expectedProjectId?: string) {
    if (expectedProjectId !== undefined) this.owner(expectedProjectId, 'expected project')
  }

  // An unscoped standalone store can be inspected without adopting its rows
  // into a project. A scoped import must match startup ownership exactly.
  owner(id: unknown, location: string) {
    check(id === undefined || typeof id === 'string' && id && id.trim() === id, `Invalid project ID: ${location}`)
    if (this.projectId === undefined) this.projectId = id ?? null
    check((id ?? null) === this.projectId, `Session project mismatch: ${location}`)
  }

  register(state: SessionState, archived = false) {
    const { sessionId: id, segmentIndex } = state
    this.owner(state.projectId, id)
    check(typeof id === 'string' && id.trim() && id !== '__proto__' && !id.includes('\0') && id.isWellFormed(), 'Invalid session ID')
    check(!this.ids.has(id) && !this.cold.has(id), `Duplicate session identity: ${id}`)
    this.ids.add(id)
    check(Number.isSafeInteger(segmentIndex) && segmentIndex >= 0, `Invalid segment index: ${id}`)
    if (archived) this.cold.add(id)
    for (let index = 0; index <= segmentIndex; index++) {
      const physical = physicalSessionId(state, index)
      check(!this.segments.has(physical) && !this.cold.has(physical), `Ambiguous physical segment: ${physical}`)
      this.segments.set(physical, id)
      if (archived) this.cold.add(physical)
      // A pointer may exist before the first append. Multi-segment chains may not have holes.
      else if (segmentIndex) check(this.files.has(`${physical}.jsonl`), `Missing physical segment: ${physical}`)
    }
  }
}

// Preserve number lexemes (including integers beyond JS precision) and metadata
// not exposed by the current store API. Only extract the four indexed fields.
function stateReader(json: DatabaseSync) {
  const metadata = json.prepare(`SELECT json_remove(?, '$.sessionId', '$.segmentIndex', '$.lastActivityAt', '$.lastKnownTokens') AS data`)
  const duplicate = json.prepare('SELECT 1 FROM json_tree(?) GROUP BY parent, key HAVING count(*) > 1 LIMIT 1')
  return async (source: string, name: string) => {
    const text = utf8.decode(await readFile(join(source, name)))
    const raw = object(text, name)
    check(!duplicate.get(text), `Duplicate metadata key: ${name}`)
    const { sessionId, segmentIndex, lastActivityAt, lastKnownTokens, ...rest } = raw
    check(typeof sessionId === 'string' && name === `${safeSessionId(sessionId)}.json`, `Invalid state filename: ${name}`)
    check(raw.statePersistence === undefined, `Fresh automation policy in ordinary state: ${name}`)
    check(lastActivityAt === undefined || typeof lastActivityAt === 'string' && !lastActivityAt.includes('\0') && lastActivityAt.isWellFormed(), `Invalid activity time: ${name}`)
    check(lastKnownTokens === undefined || typeof lastKnownTokens === 'number' && Number.isSafeInteger(lastKnownTokens) && lastKnownTokens >= 0, `Invalid token count: ${name}`)
    const history = raw.history
    const index = segmentIndex === undefined ? Array.isArray(history) && history.length ? history.length - 1 : 0 : segmentIndex
    check(typeof index === 'number' && Number.isSafeInteger(index) && index >= 0, `Invalid segment index: ${name}`)
    const data = String(metadata.get(text)!.data)
    check(isDeepStrictEqual(JSON.parse(data), rest), `Ambiguous metadata: ${name}`)
    const row = { key: sessionId, segment_count: index, last_activity_at: lastActivityAt ?? null,
      last_known_tokens: lastKnownTokens ?? null, prototype: `{"version":1,"metadata":${data}}` }
    const state = SqliteSessionStore.decodeStateRow(row)
    if (history !== undefined) check(Array.isArray(history) && (history.length === index + 1 || !history.length && !index)
      && history.every((id, i) => id === physicalSessionId(state, i)), `Unrepresentable legacy segment history: ${name}`)
    for (const field of ['parent', 'parentSessionId', 'parentToolCallId', 'workspaceRoot', 'children', 'mode', 'executionStatus',
      'executionId', 'executionKey', 'completionReported', 'completed', 'config', 'preloadTools', 'automationVersion'] as const) {
      check(raw[field] === undefined || isDeepStrictEqual(raw[field], state[field]), `Invalid ${field}: ${name}`)
    }
    return { row, state }
  }
}

// Like the strict JSONL recovery reader: reject torn tails, invalid UTF-8 and
// malformed/non-object records. Keep the original text, not a rendered history.
async function* lines(source: string, name: string) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let tail = '', number = 0, found = false
  for await (const chunk of createReadStream(join(source, name))) {
    const parts = decoder.decode(chunk, { stream: true }).split('\n')
    parts[0] = tail + parts[0]
    tail = parts.pop()!
    for (const line of parts) {
      number++
      if (!line.trim()) continue
      const text = line.endsWith('\r') ? line.slice(0, -1) : line
      const record = object(text, `${name}:${number}`)
      yield { text, record, first: found ? undefined : record }
      found = true
    }
  }
  check(!tail && !decoder.decode() && found, `Empty or torn session log: ${name}:${number + 1}`)
}

async function live(source: string, index: Inventory, db?: DatabaseSync) {
  const json = new DatabaseSync(':memory:')
  json.exec('PRAGMA temp_store=MEMORY')
  const read = stateReader(json)
  try {
    const stateInsert = db?.prepare('INSERT INTO session_states(key,segment_count,last_activity_at,last_known_tokens,prototype) VALUES(?,?,?,?,?)')
    const writer = db && new SqliteLogWriter(db)
    // The destination is disposable, so periodically commit rather than keep
    // an extra WAL the size of the entire transcript corpus until the end.
    db?.exec('BEGIN')
    let pending = 0
    function flush(chars: number) {
      pending += chars
      if (pending >= 16 * 1024 * 1024) {
        db?.exec('COMMIT; BEGIN')
        pending = 0
      }
    }
    for (const name of index.files.keys()) {
      if (!name.endsWith('.json') || basename(name) !== name) continue
      const { row, state } = await read(source, name)
      index.register(state)
      stateInsert?.run(row.key, row.segment_count, row.last_activity_at, row.last_known_tokens, row.prototype)
      flush(row.prototype.length)
      index.stats.states++
    }
    for (const name of index.files.keys()) {
      if (!name.endsWith('.jsonl')) continue
      const id = name.slice(0, -6)
      check(id && !index.cold.has(id), `Invalid or cold-archived live log: ${name}`)
      const owner = index.segments.get(id)
      const segment = writer?.segment(id)
      for await (const { text, record, first } of lines(source, name)) {
        if (first?.projectId !== undefined) index.owner(first.projectId, name)
        if (owner && first?.sessionId !== undefined) check(first.sessionId === owner, `Conflicting segment owner: ${name}`)
        if (segment !== undefined) writer?.insert(segment, text, record)
        flush(text.length)
        index.stats.records++
      }
      index.stats.logs++
    }
    if (!db) return
    db.exec('COMMIT')
    integrity(db, 'sessions.db')
    const stateRead = db.prepare('SELECT key,segment_count,last_activity_at,last_known_tokens,prototype FROM session_states WHERE key=?')
    check(db.prepare('SELECT count(*) AS n FROM session_states').get()?.n === index.stats.states, 'State count mismatch')
    assertSessionSchema(db)
    check(!db.prepare('PRAGMA foreign_key_check').get(), 'Invalid session segment reference')
    check(db.prepare('SELECT count(*) AS n FROM session_segments').get()?.n === index.stats.logs, 'Segment count mismatch')
    const rows = db.prepare(`SELECT s.physical_id, l.data, l.receipt FROM session_logs l
      LEFT JOIN session_segments s ON s.id=l.segment_id ORDER BY l.seq`).iterate()
    for (const name of index.files.keys()) {
      if (name.endsWith('.json') && basename(name) === name) {
        const { row } = await read(source, name)
        check(isDeepStrictEqual({ ...stateRead.get(row.key) }, row), `State verification failed: ${name}`)
      } else if (name.endsWith('.jsonl')) {
        const id = name.slice(0, -6)
        for await (const { text, record } of lines(source, name)) {
          const row = rows.next().value
          const receipt = typeof record.channel_input_id === 'string' ? record.channel_input_id : null
          check(row?.physical_id === id && row.data === text && row.receipt === receipt, `Record verification failed: ${name}`)
        }
      }
    }
    check(rows.next().done, 'Unexpected extra session records')
  } finally { json.close() }
}

function sha256(data: string | Buffer) { return createHash('sha256').update(data).digest('hex') }

function validateReferences(db: DatabaseSync, table: 'resources' | 'claims', index: Inventory) {
  const fields = table === 'resources' ? 'project,folder' : 'project_id AS project,folder_id AS folder'
  for (const { project, folder, workdir } of db.prepare(`SELECT ${fields},workdir FROM ${table}`).iterate()) {
    index.owner(project, table)
    validateOwnership({ ownershipVersion: 2, projectId: project, folderId: folder === '' ? undefined : folder,
      workdir: workdir === '' ? undefined : object(workdir, table) })
  }
}

// Both backends use exactly the same cold database. Verify every compressed
// block and its original coordinates, never materializing an entire transcript.
function checkCold(db: DatabaseSync, index: Inventory) {
  validateReferences(db, 'resources', index)
  const resource = db.prepare('SELECT 1 FROM resources WHERE project=? AND folder=? AND workdir=?')
  const segment = db.prepare('SELECT owner,total FROM segments WHERE id=?')
  const blocks = db.prepare('SELECT * FROM blocks WHERE physical=? ORDER BY start')
  let segments = 0, seen = 0
  for (const row of db.prepare('SELECT * FROM archives').iterate()) {
    check(row.committed === 1 && row.pending === null, `Incomplete or pending cold archive: ${row.id}`)
    const snapshot = object(row.state, 'cold archive state')
    const state = snapshot.state as SessionState
    const summary = object(row.summary, 'cold archive summary')
    check(snapshot.version === 1 && state && snapshot.checksum === sha256(JSON.stringify(state)), `Archive state checksum mismatch: ${row.id}`)
    check(state.sessionId === row.id && !state.statePersistence && state.segmentIndex <= 4096 &&
      (state.projectId ?? null) === row.project && summary.sessionId === row.id && summary.archivedAt === row.at &&
      summary.segmentIndex === state.segmentIndex && summary.projectId === state.projectId, `Cold archive identity mismatch: ${row.id}`)
    validateOwnership({ ...state })
    if (state.projectId) check(resource.get(state.projectId, state.folderId ?? '', state.workdir ? JSON.stringify(state.workdir) : ''),
      `Missing archive resource: ${state.sessionId}`)
    retirementReceiptSchema.parse(state.retirement)
    index.register(state, true)
    let records = 0, bytes = 0
    for (let i = 0; i <= state.segmentIndex; i++) {
      const id = physicalSessionId(state, i)
      const part = segment.get(id)
      check(part && part.owner === state.sessionId, `Missing or ambiguous archived segment: ${id}`)
      segments++
      let count = 0
      for (const block of blocks.iterate(id)) {
        check(block.data instanceof Uint8Array && block.start === count, `Invalid archive block or gap: ${id}`)
        const data = gunzipSync(block.data, { maxOutputLength: 16 * 1024 * 1024 })
        check(data.length === block.size && sha256(data) === block.checksum, `Archive block checksum mismatch: ${id}`)
        const rows = JSON.parse(utf8.decode(data))
        check(Array.isArray(rows) && rows.length && rows.length === block.count &&
          rows.every(r => r && typeof r === 'object' && !Array.isArray(r)), `Invalid archived records: ${id}`)
        count += rows.length
        bytes += data.length - 1 // replace array brackets and commas with one LF per record
        seen++
      }
      check(part.total === count, `Incomplete archived segment: ${id}`)
      records += count
    }
    check(summary.recordCount === records && summary.byteLength === bytes, `Cold archive size mismatch: ${row.id}`)
    index.stats.coldArchived++
    index.stats.coldRecords += records
  }
  check(db.prepare('SELECT count(*) AS n FROM segments').get()?.n === segments &&
    db.prepare('SELECT count(*) AS n FROM blocks').get()?.n === seen, 'Unowned archive segments or blocks')
}

async function cold(source: string, index: Inventory, destination?: string) {
  const file = join(COLD, DB)
  if (!index.files.has(file)) return
  if (destination) {
    await mkdir(join(destination, COLD))
    await copyVerified(join(source, file), join(destination, file))
  }
  const db = immutable(join(destination ?? source, file))
  try { checkCold(db, index) } finally { db.close() }
}

interface Active { state: SessionState; text: string; indexed: boolean }

async function slots(source: string, index: Inventory, json: DatabaseSync) {
  const active = new Map<string, Active>()
  const extract = json.prepare(`SELECT key,value,type FROM json_each(?, '$.active')`)
  const duplicate = json.prepare('SELECT 1 FROM json_tree(?) GROUP BY parent, key HAVING count(*) > 1 LIMIT 1')
  for (const name of index.files.keys()) {
    if (dirname(name) !== FRESH || !name.endsWith('.json')) continue
    const raw = utf8.decode(await readFile(join(source, name)))
    const slot = object(raw, name)
    const { projectId, jobId } = slot
    check(slot.version === 1 && typeof projectId === 'string' && projectId && typeof jobId === 'string' && jobId &&
      slot.active && typeof slot.active === 'object' && !Array.isArray(slot.active) &&
      basename(name) === sha256(JSON.stringify([projectId, jobId])) + '.json', `Invalid fresh automation slot: ${name}`)
    check(Object.keys(slot).length === 4 && !duplicate.get(raw), `Unknown or duplicate fresh automation slot metadata: ${name}`)
    index.owner(projectId, name)
    const size = active.size
    for (const { key, value, type } of extract.iterate(raw)) {
      check(type === 'object' && typeof value === 'string', `Invalid fresh automation state: ${name}`)
      const state = validateFreshAutomationState(JSON.parse(value))
      parseStoredSelfMetadata(state)
      check(key === state.sessionId && state.projectId === projectId && state.automation!.jobId === jobId,
        `Fresh automation identity mismatch: ${name}`)
      index.register(state)
      active.set(state.sessionId, { state, text: value, indexed: false })
    }
    check(active.size - size === Object.keys(slot.active).length, `Fresh automation slot count mismatch: ${name}`)
  }
  index.stats.freshActive = active.size
  return active
}

function checkFresh(db: DatabaseSync, active: Map<string, Active>, index: Inventory) {
  validateReferences(db, 'claims', index)
  check(!db.prepare(`SELECT 1 FROM features f LEFT JOIN runs r ON f.session_id=r.session_id AND f.project_id=r.project_id
    AND f.job_id=r.job_id AND f.started_at=r.started_at AND r.archived=1 WHERE r.session_id IS NULL LIMIT 1`).get(), 'Broken automation feature index')
  for (const row of db.prepare('SELECT * FROM runs').iterate()) {
    const id = row.session_id
    check(typeof id === 'string', 'Invalid fresh automation run ID')
    const slot = active.get(id)
    let state: SessionState
    if (row.archived === 1) {
      check(!slot && typeof row.state === 'string', `Overlapping active/archive or missing finalized state: ${id}`)
      state = validateFreshAutomationState(JSON.parse(row.state))
      check(state.automationCallerSettled && ['completed', 'failed', 'cancelled'].includes(state.executionStatus ?? '')
        && !state.recovery && (!state.reportTo || state.completionReported), `Unsettled archived automation: ${id}`)
      index.register(state)
      index.stats.freshArchived++
    } else {
      check(row.archived === 0 && row.state === null && slot && !slot.indexed, `Missing or conflicting active slot: ${id}`)
      slot.indexed = true
      state = slot.state
    }
    const workdir = row.workdir === null ? undefined : parseWorkdirRef(object(row.workdir, id))
    check(id === state.sessionId && row.project_id === state.projectId && row.job_id === state.automation!.jobId &&
      row.run_id === state.automation!.runId && row.started_at === state.automation!.startedAt && row.execution_id === state.executionId &&
      row.execution_key === (state.executionKey ?? null) && row.parent_id === (state.parentSessionId ?? state.parent?.id ?? null) &&
      row.folder_id === (state.folderId ?? null) && isDeepStrictEqual(workdir, state.workdir), `Fresh automation index mismatch: ${id}`)
  }
}

// Retain the finalized rows, revision, claims (including historical ones) and
// feature index. Only the active runs differ: SQLite stores the slot inline.
async function fresh(source: string, index: Inventory, destination?: string) {
  const file = join(FRESH, DB)
  const original = index.files.has(file) ? immutable(join(source, file)) : undefined
  const json = new DatabaseSync(':memory:')
  json.exec('PRAGMA temp_store=MEMORY')
  try {
    const active = await slots(source, index, json)
    if (original) checkFresh(original, active, index)
    if (!destination || !original && !active.size) return
    const target = join(destination, TARGET_FRESH, DB)
    if (original) {
      await mkdir(dirname(target))
      await copyVerified(join(source, file), target)
    }
    const freshStore = new FreshAutomationStateStore(destination, 'sqlite')
    try {
      // A JSON slot may have committed before its index entry. Use the same
      // recovery as listActive, but only on the new SQLite store.
      for (const slot of active.values()) if (!slot.indexed) await freshStore.save(slot.state)
      await freshStore.revision()
    } finally { freshStore.close() }
    const db = new DatabaseSync(target)
    try {
      db.exec('BEGIN')
      const update = db.prepare('UPDATE runs SET state=? WHERE session_id=? AND archived=0')
      for (const [id, { text }] of active) check(update.run(text, id).changes === 1, `Failed to migrate active run: ${id}`)
      db.exec('COMMIT')
      integrity(db, target)
      const read = db.prepare('SELECT * FROM runs WHERE session_id=?')
      for (const row of original?.prepare('SELECT * FROM runs').iterate() ?? []) {
        const expected = active.get(String(row.session_id))?.text ?? row.state
        check(isDeepStrictEqual({ ...read.get(row.session_id) }, { ...row, state: expected }), `Automation verification failed: ${row.session_id}`)
      }
      for (const [id, { text }] of active) check(read.get(id)?.state === text, `Active slot verification failed: ${id}`)
      check(db.prepare('SELECT count(*) AS n FROM runs').get()?.n === active.size + index.stats.freshArchived, 'Automation count mismatch')
    } finally { db.close() }
  } finally { json.close(); original?.close() }
}

/** Convert exactly one quiescent Project sessions directory. No runtime init,
 * alias remapping, archive cleanup, source writes or in-place replacement. */
export async function convertSessionDirectory(source: string, destination?: string, expectedProjectId?: string): Promise<SessionConversionStats> {
  check(source && (await lstat(source)).isDirectory(), 'Expected an existing sessions directory, not a symlink')
  source = await realpath(source)
  const index = new Inventory(await inventory(source), expectedProjectId)
  let created: { dev: bigint; ino: bigint } | undefined
  if (destination !== undefined) {
    check(destination, 'A new destination directory is required')
    const target = resolve(destination)
    destination = join(await realpath(dirname(target)), basename(target))
    const path = relative(source, destination)
    check(isAbsolute(path) || path === '..' || path.startsWith('..' + sep), 'Destination must be outside source')
    // EEXIST never reaches the cleanup handler.
    await mkdir(destination, { mode: 0o700 })
    created = await lstat(destination, { bigint: true })
  }
  try {
    if (index.files.has(RECEIPT)) {
      const path = join(source, RECEIPT)
      const { projectId } = object(utf8.decode(await readFile(path)), RECEIPT)
      check(typeof projectId === 'string' && projectId, 'Invalid channel migration receipt')
      index.owner(projectId, RECEIPT)
      await readChannelSessionAliases(source, projectId)
      if (destination) await copyVerified(path, join(destination, RECEIPT))
    }
    await cold(source, index, destination)
    await fresh(source, index, destination)
    // Let the runtime create the current tables and secondary indexes. Do not
    // call init(): it owns mutating recovery of pending archive transfers.
    if (destination) new SqliteSessionStore(destination).close()
    const db = destination ? new DatabaseSync(join(destination, 'sessions.db')) : undefined
    try { await live(source, index, db) } finally { db?.close() }
    check(isDeepStrictEqual(await inventory(source), index.files), 'Source changed during conversion')
    return index.stats
  } catch (error) {
    if (destination && created) {
      try {
        const current = await lstat(destination, { bigint: true })
        check(current.isDirectory() && current.ino === created.ino && current.dev === created.dev, 'Refusing to clean replaced destination')
        await rm(destination, { recursive: true, maxRetries: 3 })
      } catch (cleanup) { throw new AggregateError([error, cleanup], `Conversion and cleanup failed: ${destination}`) }
    }
    throw error
  }
}
