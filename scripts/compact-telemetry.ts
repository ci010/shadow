import { linkSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { foldInventoryErrors, sweepTelemetry } from '../src/otel/retention.ts'

const usage = `Usage: node --import tsx scripts/compact-telemetry.ts --db ABSOLUTE_PATH [--out NEW_ABSOLUTE_PATH] [--fold-inventory-errors]
Without --out: online read-only estimate. With --out: write a standalone snapshot only.
Optional fold: retain first and last samples per hour of exact repeated legacy inventory errors, not every occurrence.`

// Match the store's layout, including v1 databases upgraded by adding name at the end.
const tables = {
  otel_spans: 'id trace_id span_id parent_span_id name kind start_time end_time status_code status_message attributes events resource scope',
  otel_logs: 'id time observed_time severity severity_text body attributes trace_id span_id resource scope',
  otel_metrics: 'id time name description unit type data attributes resource scope',
  otel_session_span_index: 'trace_id span_id row_id parent_span_id session_id physical_session_id has_start_time name',
}

function validate(db: DatabaseSync) {
  db.exec('PRAGMA trusted_schema = OFF')
  const unexpected = db.prepare(`
    SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view')
    UNION ALL SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND (
      type <> 'table' OR name NOT IN (
        'sqlite_schema', 'sqlite_sequence', 'sqlite_stat1', 'sqlite_stat4',
        'otel_retention', 'otel_hourly', ?, ?, ?, ?
      )
    ) LIMIT 1
  `).get(...Object.keys(tables))
  if (unexpected) throw new Error('Unsupported schema')
  for (const [name, columns] of Object.entries(tables)) {
    const rows = db.prepare(`PRAGMA main.table_xinfo(${name})`).all()
    const pk = rows.filter(row => row.pk).sort((a, b) => Number(a.pk) - Number(b.pk))
    const ownership = name === 'otel_session_span_index'
    if (rows.map(row => row.name).join(' ') !== columns || rows.some(row => row.hidden)
      || pk.map(row => row.name).join(' ') !== (ownership ? 'trace_id span_id' : 'id')
      || (!ownership && (pk[0].type !== 'INTEGER' || !db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? AND instr(upper(sql),'AUTOINCREMENT')>0`).get(name)))) {
      throw new Error('Unsupported columns or primary key')
    }
  }
  if (!db.prepare(`SELECT 1 FROM pragma_index_list('otel_session_span_index') i
    WHERE i.[unique]=1 AND i.partial=0 AND (SELECT group_concat(name) FROM pragma_index_info(i.name))='row_id'`).get()) {
    throw new Error('Unsupported ownership index')
  }
}

function checkOwnership(db: DatabaseSync) {
  if (db.prepare(`SELECT 1 FROM otel_session_span_index i LEFT JOIN otel_spans s ON s.id=i.row_id
      WHERE s.id IS NULL OR i.trace_id IS NOT s.trace_id OR i.span_id IS NOT s.span_id LIMIT 1`).get()) {
    throw new Error('Inconsistent trace ownership')
  }
}

function checkFiles(path: string, output: boolean) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (!info && (output || suffix)) continue
    if (output || !info?.isFile() || info.nlink !== 1) throw new Error('Unsafe path')
  }
}

function processSnapshot(db: DatabaseSync, dryRun: boolean, fold: boolean) {
  const now = Date.now()
  const report = sweepTelemetry(db, now, { dryRun })
  return fold ? { ...report, ...foldInventoryErrors(db, now, dryRun) } : report
}

function compact(path: string, fold: boolean) {
  const db = new DatabaseSync(path)
  try {
    validate(db) // Check the actual snapshot, not just the earlier live schema.
    db.exec('PRAGMA journal_mode = DELETE')
    checkOwnership(db)
    const report = processSnapshot(db, false, fold)
    db.exec('VACUUM')
    checkOwnership(db)
    const checks = db.prepare('PRAGMA integrity_check').all()
    if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw new Error('Integrity check failed')
    return report
  } finally {
    db.close()
  }
}

async function run(source: string, fold: boolean, out?: string) {
  checkFiles(source, false)
  const db = new DatabaseSync(source, { readOnly: true })
  let temp: string | undefined
  try {
    let snapshot: string
    try {
      validate(db)
      if (!out) return processSnapshot(db, true, fold)
      checkFiles(out, true)
      // Stage on the destination volume, never in a predictable shared file.
      temp = mkdtempSync(join(dirname(out), '.compact-telemetry-'))
      snapshot = join(temp, 'snapshot.db')
      writeFileSync(snapshot, '', { flag: 'wx', mode: 0o600 })
      await backup(db, snapshot)
    } finally {
      db.close()
    }
    const report = compact(snapshot, fold)
    checkFiles(out, true)
    // Atomic no-clobber publication: rename could replace a file created during backup.
    linkSync(snapshot, out)
    return report
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true })
  }
}

function absoluteFile(path: string) {
  if (!isAbsolute(path) || /[/\\]$/.test(path) || ['.', '..'].includes(basename(path))) {
    throw new Error('Expected an absolute file path')
  }
  return join(realpathSync(dirname(path)), basename(path))
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage)
  const fold = args.at(-1) === '--fold-inventory-errors'
  if (fold) args = args.slice(0, -1)
  if (args[0] !== '--db' || !(args.length === 2 || (args.length === 4 && args[2] === '--out'))) {
    throw new Error('Invalid arguments')
  }
  const source = absoluteFile(args[1])
  const out = args.length === 4 ? absoluteFile(args[3]) : undefined
  if (out) {
    console.error('Snapshot only, not live. Stop all writers BEFORE generating a replacement copy. No deployment is performed.')
    // Never publish into a live or potential SQLite sidecar location.
    if (/-(wal|shm|journal)$/i.test(out)) throw new Error('Reserved filename')
  }
  const report = await run(source, fold, out)
  console.log(JSON.stringify({ mode: out ? 'snapshot' : 'estimate', ...report }))
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch {
    // SQLite diagnostics can contain data or schema fragments; do not print them.
    console.error(`${usage}\nFailed: check paths, free space, and Shadow telemetry v2 schema. Existing files and links are not accepted as output.`)
    process.exitCode = 1
  }
}
