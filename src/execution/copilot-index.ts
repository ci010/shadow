import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, constants as sqlite } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const MAX_SNAPSHOT = 512n * 1024n * 1024n
const MAX_EXPORT = 32 * 1024 * 1024
const MAX_ROWS = 50_000

export async function regular(path: string) {
  try {
    const info = await lstat(path, { bigint: true })
    if (info.isFile() && info.nlink === 1n && await realpath(path) === path) return info
    return null
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

export function version(info: BigIntStats) {
  return createHash('sha256').update(`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`).digest('hex')
}

async function inspect(path: string) {
  const file = await regular(path)
  if (file === undefined) return
  const wal = await regular(path + '-wal')
  if (!file?.size || wal === null || await regular(path + '-shm') === null || await regular(path + '-journal') !== undefined
    || file.size + (wal?.size ?? 0n) > MAX_SNAPSHOT) throw new Error('Unsupported Copilot index')
  const identity = createHash('sha256').update(path).update(version(file)).update(wal ? version(wal) : '').digest('hex')
  return { file, wal, identity }
}

async function copy(source: string, target: string, expected: BigIntStats, signal: AbortSignal) {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (version(await input.stat({ bigint: true })) !== version(expected) || await realpath(source) !== source) throw new Error('Index replaced')
    const output = await open(target, 'wx', 0o600)
    try {
      const buffer = Buffer.alloc(512 * 1024)
      for (let left = Number(expected.size); left > 0;) {
        signal.throwIfAborted()
        const { bytesRead } = await input.read(buffer, 0, Math.min(left, buffer.length))
        if (!bytesRead) throw new Error('Index truncated')
        await output.writeFile(buffer.subarray(0, bytesRead))
        left -= bytesRead
      }
    } finally { await output.close() }
  } finally { await input.close() }
}

// Even readOnly SQLite can create/update -shm. immutable ignores WAL, so only
// use it for a checkpointed DB. Recover pending frames on a private local copy.
async function query<T>(path: string, state: NonNullable<Awaited<ReturnType<typeof inspect>>>, signal: AbortSignal,
  read: (db: DatabaseSync) => T) {
  let temp: string | undefined
  try {
    let uri = pathToFileURL(path).href + '?immutable=1'
    if (state.wal?.size) {
      temp = await mkdtemp(join(tmpdir(), 'copilot-index-'))
      uri = join(temp, 'snapshot.db')
      await copy(path, uri, state.file, signal)
      await copy(path + '-wal', uri + '-wal', state.wal, signal)
    }
    signal.throwIfAborted()
    const db = new DatabaseSync(uri, { readOnly: true })
    let value: T
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
      for (const table of ['sessions', 'turns']) {
        if (db.prepare(`PRAGMA main.table_list('${table}')`).get()?.type !== 'table'
          || db.prepare(`PRAGMA main.table_xinfo('${table}')`).all().some(col => col.hidden !== 0)) {
          throw new Error('Invalid index schema')
        }
      }
      db.setAuthorizer((action, table, column, schema, indirect) => {
        if (!indirect && (action === sqlite.SQLITE_SELECT || action === sqlite.SQLITE_FUNCTION)) return sqlite.SQLITE_OK
        if (!indirect && action === sqlite.SQLITE_READ && schema === 'main' && column && (
          (table === 'sessions' && ['id', 'cwd'].includes(column)) ||
          (table === 'turns' && ['id', 'session_id', 'turn_index', 'user_message', 'assistant_response', 'timestamp'].includes(column))
        )) return sqlite.SQLITE_OK
        return sqlite.SQLITE_DENY
      })
      value = read(db)
    } finally { db.close() }
    signal.throwIfAborted()
    if ((await inspect(path))?.identity !== state.identity) throw new Error('Index changed')
    return value
  } finally { if (temp) await rm(temp, { recursive: true, force: true }) }
}

const whitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
const nonempty = `(typeof(user_message)='text' AND trim(user_message,$ws) <> '') OR
  (typeof(assistant_response)='text' AND trim(assistant_response,$ws) <> '')`

export async function scanIndex(path: string, signal: AbortSignal) {
  const state = await inspect(path)
  if (!state) return
  return query(path, state, signal, db => {
    // Validate all required columns even for empty tables. Include orphaned
    // turns, and metadata-only sessions (count zero), without joining bodies.
    db.prepare('SELECT id,cwd FROM sessions LIMIT 0')
    db.prepare('SELECT id,turn_index,timestamp FROM turns LIMIT 0')
    const keys = new Map<string, number>()
    for (const row of db.prepare(`SELECT id FROM sessions WHERE octet_length(id)<=1020`).iterate()) {
      if (typeof row.id === 'string') keys.set(row.id, 0)
      if (keys.size > MAX_ROWS) throw new Error('Too many index entries')
    }
    for (const row of db.prepare(`SELECT session_id, count(1) AS turns FROM turns
      WHERE octet_length(session_id)<=1020 AND CASE
        WHEN octet_length(user_message)>${MAX_EXPORT} OR octet_length(assistant_response)>${MAX_EXPORT} THEN 1
        ELSE (${nonempty}) END GROUP BY session_id`).iterate({ $ws: whitespace })) {
      if (typeof row.session_id === 'string') keys.set(row.session_id, Number(row.turns))
      if (keys.size > MAX_ROWS) throw new Error('Too many index entries')
    }
    return keys
  })
}

function synthesize(db: DatabaseSync, key: string) {
  const cwd = db.prepare(`SELECT cwd FROM sessions WHERE id=? AND typeof(cwd)='text' AND octet_length(cwd)<=16384`).get(key)?.cwd
  const parts: Buffer[] = []
  let size = 0
  function append(event: object) {
    const line = Buffer.from(JSON.stringify(event) + '\n')
    size += line.length
    if (size > MAX_EXPORT) throw new Error('Index session too large')
    parts.push(line)
  }
  // Bound work before SQLite sorts or Node materializes message bodies.
  const totals = db.prepare(`SELECT count(1) AS n, total(ifnull(octet_length(user_message),0) +
    ifnull(octet_length(assistant_response),0) + ifnull(octet_length(timestamp),0) +
    ifnull(octet_length(turn_index),0) + ifnull(octet_length(id),0)) AS bytes
    FROM turns WHERE session_id=?`).get(key)
  if (!totals || Number(totals.n) > MAX_ROWS || Number(totals.bytes) > MAX_EXPORT) throw new Error('Index session too large')
  const rows = db.prepare(`SELECT turn_index, timestamp, user_message, assistant_response FROM turns
    WHERE session_id=? AND (${nonempty}) ORDER BY turn_index,id`)
  let count = 0
  for (const row of rows.iterate({ $ws: whitespace }, key)) {
    if (++count > MAX_ROWS || !Number.isSafeInteger(row.turn_index) || row.timestamp instanceof Uint8Array) throw new Error('Invalid index turn')
    for (const [type, content] of [['user.message', row.user_message], ['assistant.message', row.assistant_response]]) {
      if (typeof content === 'string' && content.trim()) append({ type, timestamp: row.timestamp, data: { turn_index: row.turn_index, content } })
    }
  }
  if (!parts.length) throw new Error('No indexed messages')
  append({ type: 'session.start', data: { sessionId: key, context: { cwd }, indexTurns: count } })
  parts.unshift(parts.pop()!)
  return Buffer.concat(parts, size)
}

// Keep at most one bounded multi-chunk export briefly, never a DB or handle.
// Each RPC revalidates both source identities before reusing any bytes.
let pending: { identity: string; key: string; bytes: Buffer; timer: NodeJS.Timeout } | undefined
export async function readIndex(path: string, key: string, offset: number, chunk: number, signal: AbortSignal) {
  const state = await inspect(path)
  if (!state) throw new Error('Missing index')
  const { identity } = state
  const bytes = offset && pending?.identity === identity && pending.key === key ? pending.bytes
    : await query(path, state, signal, db => synthesize(db, key))
  if (offset > bytes.length) throw new Error('Invalid index offset')
  if (pending?.bytes === bytes || offset + chunk < bytes.length) {
    clearTimeout(pending?.timer)
    pending = offset + chunk < bytes.length
      ? { identity, key, bytes, timer: setTimeout(() => { pending = undefined }, 30_000).unref() } : undefined
  }
  return { version: identity, size: bytes.length, offset, data: bytes.toString('base64', offset, offset + chunk) }
}
