import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { link, mkdir, readFile, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { withTempWorkspace } from '../src/testing/workspace.ts'
import { safeSessionId } from '../src/utils/paths.ts'
import { migrateSessions } from './migrate-sessions-to-sqlite.ts'

const sessions = (home: string, id = 'default') => join(home, 'projects', id, 'state', 'sessions')
const message = JSON.stringify({ role: 'user', content: 'Synthetic', channel_input_id: 'synthetic-input', timestamp: '2026-01-01T00:00:00.000Z' })
const stats = { states: 0, logs: 1, records: 1, freshActive: 0, freshArchived: 0, coldArchived: 0, coldRecords: 0 }

async function fixture(root: string, ids = ['default']) {
  const home = join(root, 'Main data'), out = join(root, 'output')
  const catalog = join(home, 'projects.json')
  const source = sessions(home)
  await mkdir(source, { recursive: true })
  await writeFile(catalog, JSON.stringify({ version: 2, projects: ids.map(id => ({ id, name: id, createdAt: new Date().toISOString() })), folders: [] }))
  const log = join(source, 'orphan.jsonl')
  await writeFile(log, message + '\n')
  const args = ['--home', home]
  return { home, source, args, log, catalog, out, write: [...args, '--write', '--out', out] }
}

async function stub(source: string, destination?: string) {
  if (destination) {
    await mkdir(destination)
    await writeFile(join(destination, 'sessions.db'), source, { flag: 'wx' })
  }
  return stats
}

test('read-only Main discovery skips absent and SQLite-only stores and writes isolated Project trees only on request', async () => withTempWorkspace(async root => {
  const { home, args, write, out, catalog, log } = await fixture(root, ['default', '工作', 'unused', 'sqlite'])
  await mkdir(sessions(home, '工作'), { recursive: true })
  await mkdir(sessions(home, 'sqlite'), { recursive: true })
  const sqlite = join(sessions(home, 'sqlite'), 'sessions.db')
  await writeFile(sqlite, 'Existing; do not open or change')
  const original = await Promise.all([catalog, log, sqlite].map(path => readFile(path)))
  await assert.rejects(migrateSessions(['--sessions-dir', dirname(sqlite)], stub), /Existing SQLite/)
  const before = await readdir(root, { recursive: true })
  const preflight = await migrateSessions(args, async (source, destination, projectId) => {
    assert.ok(projectId)
    assert.equal(source, sessions(home, projectId))
    assert.equal(destination, undefined)
    return stats
  })
  assert.equal(preflight.mode, 'preflight')
  assert.deepEqual(preflight.projects.map(p => p.status), ['checked', 'checked', 'skipped-missing', 'skipped-sqlite'])
  assert.deepEqual(await readdir(root, { recursive: true }), before)
  const report = await migrateSessions(write, stub)
  assert.deepEqual(report.projects.map(p => p.status), ['converted', 'converted', 'skipped-missing', 'skipped-sqlite'])
  assert.deepEqual(report.projects.map(p => 'sessionsDbUserVersion' in p ? p.sessionsDbUserVersion : undefined), [2, 2, undefined, undefined])
  assert.deepEqual(JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')), report)
  assert.deepEqual((await readdir(join(out, 'projects'))).sort(), ['default', '工作'])
  for (const id of ['default', '工作']) assert.equal(await readFile(join(sessions(out, id), 'sessions.db'), 'utf8'), sessions(home, id))
  assert.deepEqual(await Promise.all([catalog, log, sqlite].map(path => readFile(path))), original)
  await assert.rejects(migrateSessions(write, stub), /EEXIST/)
}))

test('reject ambiguous flags, missing or unsafe catalog IDs and mixed stores before creating output', async () => withTempWorkspace(async root => {
  const { home, source, args, write, out, catalog } = await fixture(root)
  for (const extra of [['--write'], ['--out', out], ['--sessions-dir', source], ['--home', home], ['--unknown'], ['--write', '--out', '']]) {
    await assert.rejects(migrateSessions([...args, ...extra], stub))
  }
  await assert.rejects(migrateSessions(['--home', root], stub), /projects.json/)
  await writeFile(join(source, 'sessions.db'), 'mixed')
  await assert.rejects(migrateSessions(write, stub), /mixed/)
  for (const data of [{ version: 1 }, { projects: [] }, { projects: [{ id: '../other' }] }, { projects: [{ id: 'default' }, { id: 'default' }] }, { deletingProjects: ['other'] }]) {
    await writeFile(catalog, JSON.stringify({ version: 2, projects: [{ id: 'default' }], ...data }))
    await assert.rejects(migrateSessions(write, stub), /projects.json/)
  }
  await assert.rejects(stat(out), { code: 'ENOENT' })
}))

test('protect Main and source, reject linked paths and existing output', async () => withTempWorkspace(async root => {
  const { home, args, source, log, out } = await fixture(root)
  const single = ['--sessions-dir', source]
  for (const flags of [args, single]) {
    for (const parent of [home, source]) await assert.rejects(migrateSessions([...flags, '--write', '--out', join(parent, 'result')], stub), /outside/)
  }
  await mkdir(out)
  await assert.rejects(migrateSessions([...single, '--write', '--out', out], stub), /EEXIST/)
  const alias = join(root, 'alias')
  await symlink(home, alias, 'junction')
  await assert.rejects(migrateSessions(['--home', alias], stub), /link/)
  await assert.rejects(migrateSessions([...args, '--write', '--out', join(alias, 'result')], stub), /link/)
  await link(log, join(root, 'hard-link'))
  await assert.rejects(migrateSessions(args, stub), /link/)
  assert.deepEqual(await readdir(out), [])
}))

test('recent heartbeat and channel migration locks block even preflight; never remove locks', async () => withTempWorkspace(async root => {
  const { source, args } = await fixture(root)
  const pulse = join(dirname(source), 'HEARTBEAT.pulse')
  await writeFile(pulse, 'running')
  await assert.rejects(migrateSessions(args, stub), /heartbeat/)
  await utimes(pulse, 1, 1)
  await migrateSessions(args, stub)
  const lock = source + '.channel-startup-install.lock'
  await writeFile(lock, 'other')
  await assert.rejects(migrateSessions(args, stub), /lock/)
  assert.equal(await readFile(lock, 'utf8'), 'other')
}))

for (const fault of ['core failure', 'source', 'catalog', 'output', 'new store', 'lock']) {
  test(`no complete manifest after late ${fault} change or failure`, async () => withTempWorkspace(async root => {
    const { write, out, home, log, catalog, source } = await fixture(root, ['default', 'other', 'unused'])
    await mkdir(sessions(home, 'other'), { recursive: true })
    await assert.rejects(migrateSessions(write, async (path, destination) => {
      if (path !== source) {
        if (fault === 'core failure') throw new Error('Core conversion failed')
        if (fault === 'source') await writeFile(log, message.replace('Synthetic', 'Different') + '\n')
        if (fault === 'catalog') await writeFile(catalog, ' ', { flag: 'a' })
        if (fault === 'output') await writeFile(join(sessions(out), 'sessions.db'), 'changed')
        if (fault === 'new store') await mkdir(sessions(home, 'unused'), { recursive: true })
        if (fault === 'lock') await writeFile(source + '.channel-migration.lock', 'other')
      }
      return stub(path, destination)
    }), /failed|changed|lock/)
    await assert.rejects(stat(join(out, 'manifest.json')), { code: 'ENOENT' })
    await assert.rejects(migrateSessions(write, stub))
  }))
}

test('Main conversion validates catalog ownership, standalone mode does not assign a Project', async () => withTempWorkspace(async root => {
  const { source, home, args, write, out } = await fixture(root, ['default', 'other'])
  await mkdir(sessions(home, 'other'), { recursive: true })
  const sessionId = 'web:sample'
  const state = join(source, `${safeSessionId(sessionId)}.json`)
  const pointer = { sessionId, projectId: 'other', ownershipVersion: 2, segmentIndex: 0 }
  await writeFile(state, JSON.stringify(pointer))
  await assert.rejects(migrateSessions(args), /Session project mismatch/)
  await migrateSessions(['--sessions-dir', source])
  await writeFile(state, JSON.stringify({ ...pointer, projectId: 'default' }))
  const report = await migrateSessions(write)
  assert.deepEqual(report.projects.map(project => project.status), ['converted', 'converted'])
  for (const id of ['default', 'other']) assert.ok((await stat(join(sessions(out, id), 'sessions.db'))).size > 0)
}))

const run = promisify(execFile)
const cli = ['--import', 'tsx', 'scripts/migrate-sessions-to-sqlite.ts']

test('CLI help and failure paths never print history or publish partial output', async () => withTempWorkspace(async root => {
  assert.match((await run(process.execPath, [...cli, '--help'])).stdout, /read-only preflight/)
  const { write, log, out } = await fixture(root)
  await writeFile(log, 'SYNTHETIC_PRIVATE_CONTENT\n')
  await assert.rejects(run(process.execPath, [...cli, ...write]), (err: Error & { stderr: string; stdout: string }) => {
    assert.match(err.stderr, /Session conversion failed/)
    assert.doesNotMatch(err.stderr, /SYNTHETIC_PRIVATE_CONTENT/)
    assert.equal(err.stdout, '')
    return true
  })
  await assert.rejects(stat(join(out, 'manifest.json')), { code: 'ENOENT' })
}))

test('CLI with real converter checks Main, exports a standalone directory and leaves the source untouched', async () => withTempWorkspace(async root => {
  const { home, args, source, log, out } = await fixture(root, ['default', 'empty'])
  await mkdir(sessions(home, 'empty'), { recursive: true })
  await mkdir(join(source, 'empty-directory'))
  await writeFile(join(source, '.DS_Store'), 'ignored')
  const before = await readdir(root, { recursive: true })
  const preview = JSON.parse((await run(process.execPath, [...cli, ...args])).stdout)
  assert.deepEqual(preview.projects[0].stats, stats)
  assert.equal(preview.projects[1].stats.records, 0)
  assert.deepEqual(await readdir(root, { recursive: true }), before)
  const result = JSON.parse((await run(process.execPath, [...cli, '--sessions-dir', source, '--write', '--out', out])).stdout)
  assert.equal(result.projects[0].destination, join(out, 'sessions'))
  assert.deepEqual(result, JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')))
  const db = new DatabaseSync(join(out, 'sessions', 'sessions.db'), { readOnly: true })
  try {
    assert.equal(result.projects[0].sessionsDbUserVersion, 2)
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2)
    const row = db.prepare(`SELECT data, receipt FROM session_logs l JOIN session_segments s ON s.id=l.segment_id
      WHERE s.physical_id=?`).get('orphan')
    assert.equal(row?.data, message)
    assert.equal(row?.receipt, 'synthetic-input')
  } finally { db.close() }
  assert.equal(await readFile(log, 'utf8'), message + '\n')
  assert.deepEqual((await readdir(source)).sort(), ['.DS_Store', 'empty-directory', 'orphan.jsonl'])
}))
