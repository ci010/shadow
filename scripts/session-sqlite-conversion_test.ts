import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { withTempWorkspace } from '../src/testing/workspace.ts'
import { JsonlSessionStore } from '../src/sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../src/sessions/session-store-sqlite.ts'
import { LOG_BY_PHYSICAL } from '../src/sessions/sqlite-log.ts'
import { physicalSessionId } from '../src/sessions/session-identity.ts'
import { SessionHistory } from '../src/sessions/session-history.ts'
import type { SessionState } from '../src/sessions/session-store.ts'
import { safeSessionId } from '../src/utils/paths.ts'
import { convertSessionDirectory } from './session-sqlite-conversion.ts'

const freshDir = '.fresh-automation-v1-jsonl'
const coldFile = join('.conversation-archive-v1', 'archive.db')
const at = '2026-10-02T06:00:00.000Z'
const basic = (sessionId: string): SessionState => ({ sessionId, ownershipVersion: 2, projectId: 'p', segmentIndex: 0 })
const fresh = (id: string): SessionState => ({ ...basic(`cron:${id}`), mode: 'task', executionId: `exec:${id}`, executionKey: `key:${id}`,
  physicalIdVersion: 2, parentSessionId: 'web:owner', automationCallerSettled: true, executionStatus: 'completed',
  workdir: { version: 2, nodeId: 'remote', workdirId: 'synthetic' },
  automation: { jobId: 'daily', name: 'Daily', runId: `run:${id}`, contextMode: 'fresh', startedAt: at },
  statePersistence: { version: 1, jobId: 'daily', kind: 'fresh-automation' } })
const cold: SessionState = { ...basic('web:closed'), physicalIdVersion: 2, segmentIndex: 1,
  retirement: { retiredAt: at, fingerprint: 'a'.repeat(64), assessorSessionId: 'reviewer', reason: 'complete' } }

async function snapshot(dir: string) {
  const files = new Map<string, unknown>()
  for (const key of await readdir(dir, { recursive: true })) {
    const path = join(dir, key)
    const info = await lstat(path, { bigint: true })
    files.set(key, [info.ctimeNs, info.mtimeNs, info.isFile() ? await readFile(path) : undefined])
  }
  return files
}

function fixture(fn: (source: string, target: string) => Promise<void>) {
  return withTempWorkspace(async root => {
    const source = join(root, 'source #01')
    await mkdir(source)
    await fn(source, join(root, 'target'))
  })
}

test('offline conversion preserves legacy coordinates, orphan logs, exact records, metadata, aliases and tool ordering', () => fixture(async (source, target) => {
  const legacy = { ...basic('web:owner'), segmentIndex: 1, lastActivityAt: at, lastKnownTokens: 0, children: ['virtual:fork'] }
  const old = physicalSessionId(legacy, 0), current = physicalSessionId(legacy, 1)
  const child = { ...basic('virtual:fork'), physicalIdVersion: 2 as const, parent: { id: legacy.sessionId, physicalId: old, index: 2 },
    parentSessionId: legacy.sessionId, parentToolCallId: 'tool', workspaceRoot: legacy.sessionId, mode: 'task' as const,
    completed: true, completedAt: at, executionStatus: 'completed' as const }
  const physical = physicalSessionId(child)
  const receipt = JSON.stringify({ version: 1, projectId: 'p', aliases: {}, report: { identities: { old } } })
  await writeFile(join(source, '.channel-session-migration-v1.receipt'), receipt)
  await writeFile(join(source, '.DS_Store'), 'ignore')
  await mkdir(join(source, 'empty'))
  const state = JSON.stringify({ ...legacy, segmentIndex: undefined, history: [old, current], future: { id: 'large' } }).replace('"large"', '12345678901234567890')
  await writeFile(join(source, `${safeSessionId(legacy.sessionId)}.json`), state)
  const raw = ' { "channel_input_id":"输入🙂", "future":12345678901234567890, "role":"user","content":"' + '合成🙂'.repeat(40000) + '" } '
  await writeFile(join(source, old + '.jsonl'), raw + '\r\n\n{"role":"assistant","tool_calls":[{"id":"tool"}]}\n{"role":"tool","tool_call_id":"tool"}\n')
  const store = new JsonlSessionStore(source)
  try {
    await store.saveState(child.sessionId, child)
    await store.createSessionLog(current, [{ previous_physical_id: old }, { role: 'assistant', content: 'done' }])
    await store.createSessionLog(physical, [{ sessionId: child.sessionId, unknown: { nested: true } }])
    await store.createSessionLog('orphan-21', [{ old: 'unstated' }])
  } finally { store.close() }
  const before = await snapshot(source)
  const stats = { states: 2, logs: 4, records: 7, freshActive: 0, freshArchived: 0, coldArchived: 0, coldRecords: 0 }
  assert.deepEqual(await convertSessionDirectory(source), stats)
  assert.deepEqual(await snapshot(source), before)
  assert.deepEqual(await convertSessionDirectory(source, target), stats)
  assert.deepEqual(await snapshot(source), before)
  assert.equal(await readFile(join(target, '.channel-session-migration-v1.receipt'), 'utf8'), receipt)
  const db = new DatabaseSync(join(target, 'sessions.db'))
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(db.prepare('SELECT count(*) AS n FROM session_segments').get()?.n, stats.logs)
    const logs = db.prepare(`SELECT data, receipt FROM session_logs WHERE ${LOG_BY_PHYSICAL} ORDER BY seq`).all(old)
    assert.equal(logs[0].data, raw)
    assert.deepEqual(logs.map(row => row.receipt), ['输入🙂', null, null])
    assert.match(String(db.prepare('SELECT prototype FROM session_states WHERE key=?').get(legacy.sessionId)?.prototype), /"future":\{"id":12345678901234567890\}/)
  } finally { db.close() }
  const result = new SqliteSessionStore(target)
  try {
    await result.init()
    const parent = await result.getState(legacy.sessionId)
    assert.deepEqual(parent, legacy)
    assert.deepEqual(JSON.parse(JSON.stringify(await result.getState(child.sessionId))), child)
    const rows = await Array.fromAsync(result.readSessionLog(old))
    assert.deepEqual(rows.slice(1), [{ role: 'assistant', tool_calls: [{ id: 'tool' }] }, { role: 'tool', tool_call_id: 'tool' }])
    assert.deepEqual(await result.readFirstRecord(current), { previous_physical_id: old })
    assert.deepEqual(await result.readFirstRecord(physical), { sessionId: child.sessionId, unknown: { nested: true } })
    assert.deepEqual(await result.readFirstRecord('orphan-21'), { old: 'unstated' })
  } finally { result.close() }
}))

async function archive(source: string) {
  const store = new JsonlSessionStore(source)
  try {
    await store.saveState(cold.sessionId, cold)
    await store.createSessionLog(physicalSessionId(cold, 0), [{ old: 'record' }, { body: 'x'.repeat(310000) }, { end: true }])
    await store.createSessionLog(physicalSessionId(cold, 1), [{ latest: 'record' }])
    await store.archiveConversation((await store.getState(cold.sessionId))!)
  } finally { store.close() }
}

test('cold archive stays byte-identical and separate; fresh active, finalized, revision and historical claims survive', () => fixture(async (source, target) => {
  await archive(source)
  const active = { ...fresh('open'), executionStatus: 'running' as const, automationCallerSettled: false, future: 42 }
  const done = fresh('done')
  const store = new JsonlSessionStore(source)
  try {
    for (const state of [active, done]) {
      await store.saveState(state.sessionId, state)
      await store.createSessionLog(physicalSessionId(state), [{ run: state.sessionId }])
    }
    await store.archiveState(done)
  } finally { store.close() }
  const auxiliary = new DatabaseSync(join(source, freshDir, 'archive.db'))
  try { auxiliary.exec("INSERT INTO claims VALUES ('p','unused-folder',''); UPDATE archive_revision SET revision=8") }
  finally { auxiliary.close() }
  const before = await snapshot(source)
  const stats = { states: 0, logs: 2, records: 2, freshActive: 1, freshArchived: 1, coldArchived: 1, coldRecords: 4 }
  assert.deepEqual(await convertSessionDirectory(source), stats)
  assert.deepEqual(await snapshot(source), before)
  assert.deepEqual(await convertSessionDirectory(source, target), stats)
  assert.deepEqual(await snapshot(source), before)
  assert.deepEqual(await readFile(join(target, coldFile)), await readFile(join(source, coldFile)))
  const result = new SqliteSessionStore(target)
  try {
    await result.init()
    assert.deepEqual(await result.listAllStates(), { [active.sessionId]: active })
    assert.deepEqual(await result.queryArchivedStates(), [done])
    assert.deepEqual(await result.archiveFeatureStates(), [done])
    assert.equal(await result.archiveRevision(), 'archive:8')
    assert.ok((await result.listArchiveReferences()).some(r => r.folderId === 'unused-folder'))
    for (const state of [active, done]) assert.deepEqual(await result.readFirstRecord(physicalSessionId(state)), { run: state.sessionId })
    assert.equal(await result.getState(cold.sessionId), null)
    assert.deepEqual(await result.readArchivedState(cold.sessionId), cold)
    assert.deepEqual((await result.readArchivedLogRange(physicalSessionId(cold, 0), 2, 1))?.records, [{ end: true }])
    assert.deepEqual(await result.readFirstRecord(physicalSessionId(cold, 1)), { latest: 'record' })
    const db = new DatabaseSync(join(target, 'sessions.db'))
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM session_logs').get()?.n, 2) } finally { db.close() }
  } finally { result.close() }
}))

test('interrupted fresh index update restores slot only on target', () => fixture(async (source, target) => {
  const state = fresh('commit')
  const store = new JsonlSessionStore(source)
  try { await store.saveState(state.sessionId, state) } finally { store.close() }
  await rm(join(source, freshDir, 'archive.db'))
  const before = await snapshot(source)
  assert.equal((await convertSessionDirectory(source, target)).freshActive, 1)
  assert.deepEqual(before, await snapshot(source))
  const result = new SqliteSessionStore(target)
  try { assert.deepEqual(await result.getState(state.sessionId), state) } finally { result.close() }
}))

async function rejects(source: string, target: string, reason: RegExp) {
  const before = await snapshot(source)
  await assert.rejects(convertSessionDirectory(source), reason)
  await assert.rejects(convertSessionDirectory(source, target), reason)
  await assert.rejects(lstat(target), { code: 'ENOENT' })
  assert.deepEqual(before, await snapshot(source))
}

test('torn, malformed, non-object and non-UTF-8 logs stop conversion without overwriting any existing directory', () => fixture(async (source, target) => {
  const file = join(source, 'orphan.jsonl')
  for (const [data, message] of [['{}', /torn/], ['', /Empty/], ['{}\n{invalid\n', /orphan.jsonl:2/], ['null\n', /object/],
    ['[]\n', /object/], [Buffer.from([123, 34, 255, 34, 58, 49, 125, 10]), /utf-8/]] as const) {
    await writeFile(file, data)
    await rejects(source, target, message)
  }
  await mkdir(target)
  const keep = join(target, 'keep')
  await writeFile(keep, 'keep')
  await assert.rejects(convertSessionDirectory(source, target), { code: 'EEXIST' })
  assert.equal(await readFile(keep, 'utf8'), 'keep')
  await assert.rejects(convertSessionDirectory(source, join(source, 'nested')), /outside source/)
  await assert.rejects(lstat(join(source, 'nested')), { code: 'ENOENT' })
  await rm(file)
  await symlink(target, join(source, 'sessions-link'), 'junction')
  await rejects(source, join(target, 'another'), /symlink/)
}))

test('rejects mixed stores, malformed ownership, duplicate keys and ambiguous physical identities', () => fixture(async (source, target) => {
  const one = join(source, 'web_x.json')
  const state = basic('web:x')
  await writeFile(join(source, 'sessions.db'), 'not sqlite')
  await rejects(source, target, /mixed/)
  await rm(join(source, 'sessions.db'))
  await writeFile(one, JSON.stringify({ sessionId: 'web:x' }))
  await rejects(source, target, /ownership/)
  await writeFile(one, '{"sessionId":"web:z","sessionId":"web:x","ownershipVersion":2}')
  await rejects(source, target, /Duplicate/)
  await writeFile(one, JSON.stringify({ ...state, segmentIndex: 1 }))
  await rejects(source, target, /Missing physical segment/)
  await writeFile(one, JSON.stringify(state))
  await writeFile(join(source, 'web__x.json'), JSON.stringify(basic('web::x')))
  await rejects(source, target, /Ambiguous physical/)
}))

test('nonempty WAL, cold overlap, interrupted publication and bad block checksum fail closed', () => fixture(async (source, target) => {
  await archive(source)
  const path = join(source, coldFile)
  await writeFile(path + '-wal', 'uncheckpointed')
  await rejects(source, target, /WAL/)
  await rm(path + '-wal')
  const duplicate = join(source, physicalSessionId(cold) + '.jsonl')
  await writeFile(duplicate, '{}\n')
  await rejects(source, target, /cold-archived/)
  await rm(duplicate)
  for (const [sql, expected] of [["UPDATE archives SET pending='{}'", /pending/],
    ["UPDATE archives SET pending=NULL; UPDATE blocks SET checksum='broken'", /checksum/]] as const) {
    const db = new DatabaseSync(path)
    try { db.exec(sql) } finally { db.close() }
    await rejects(source, target, expected)
  }
}))

test('conflicting finalized/active run or missing active slot cannot be silently dropped', () => fixture(async (source, target) => {
  const state = fresh('collision')
  const store = new JsonlSessionStore(source)
  let slot: string, data: Buffer
  try {
    await store.saveState(state.sessionId, state)
    slot = join(source, freshDir, (await readdir(join(source, freshDir))).find(name => name.endsWith('.json'))!)
    data = await readFile(slot)
    await store.archiveState(state)
  } finally { store.close() }
  await writeFile(slot, data)
  await rejects(source, target, /Overlapping/)
  await rm(slot)
  const db = new DatabaseSync(join(source, freshDir, 'archive.db'))
  try { db.exec('DELETE FROM features; UPDATE runs SET archived=0,state=NULL') } finally { db.close() }
  await rejects(source, target, /Missing or conflicting active slot/)
}))

test('scoped and inferred ownership include ordinary pointers and auxiliary resources', () => fixture(async (source, target) => {
  const ui = join(source, 'web_user.json')
  await writeFile(ui, JSON.stringify({ ...basic('web:user'), projectId: undefined }))
  await assert.rejects(convertSessionDirectory(source, undefined, 'p'), /project mismatch/)
  await writeFile(ui, JSON.stringify(basic('web:user')))
  await assert.rejects(convertSessionDirectory(source, undefined, 'other'), /project mismatch/)
  await archive(source)
  const store = new JsonlSessionStore(source)
  const state = fresh('ref')
  try { await store.saveState(state.sessionId, state) } finally { store.close() }
  assert.equal((await convertSessionDirectory(source, undefined, 'p')).states, 1)
  await writeFile(ui, JSON.stringify({ ...basic('web:user'), projectId: 'other' }))
  await rejects(source, target, /project mismatch/)
  await rm(ui)
  const claims = new DatabaseSync(join(source, freshDir, 'archive.db'))
  try { claims.exec("INSERT INTO claims VALUES ('other','unrelated','')") } finally { claims.close() }
  await rejects(source, target, /project mismatch/)
  const resources = new DatabaseSync(join(source, coldFile))
  try { resources.exec("INSERT INTO resources VALUES ('other','unrelated','')") } finally { resources.close() }
  await assert.rejects(convertSessionDirectory(source, undefined, 'p'), /project mismatch: resources/)
}))

test('archive-only directory with unowned historical parent logs needs no active pointer', () => fixture(async (source, target) => {
  await archive(source)
  const parentLog = 'deleted-owner-4'
  await writeFile(join(source, `${parentLog}.jsonl`), '{"previous_physical_id":"deleted-owner-3"}\n')
  const stats = await convertSessionDirectory(source, target, 'p')
  assert.equal(stats.states, 0)
  assert.equal(stats.coldArchived, 1)
  const result = new SqliteSessionStore(target)
  try {
    assert.deepEqual(await result.listAllStates(), {})
    assert.deepEqual(await result.readFirstRecord(parentLog), { previous_physical_id: 'deleted-owner-3' })
    assert.deepEqual(await result.readArchivedState(cold.sessionId), cold)
  } finally { result.close() }
}))

test('explicit Project IDs in physical headers must match even without a state; old headers may omit them', () => fixture(async (source, target) => {
  const state = basic('web:test')
  const pointer = join(source, `${safeSessionId(state.sessionId)}.json`)
  const header = join(source, `${physicalSessionId(state)}.jsonl`)
  await writeFile(pointer, JSON.stringify(state))
  await writeFile(header, JSON.stringify({ projectId: 'foreign', sessionId: state.sessionId }) + '\n')
  await rejects(source, target, /project mismatch/)
  await rm(pointer)
  await assert.rejects(convertSessionDirectory(source, undefined, 'p'), /project mismatch/)
  await writeFile(join(source, 'orphan.jsonl'), '{"projectId":"p"}\n')
  await rejects(source, target, /project mismatch/)
  await writeFile(header, '{"previous_physical_id":null}\n')
  assert.equal((await convertSessionDirectory(source, target, 'p')).logs, 2)
}))

test('V2 indexes only string receipt IDs and preserves repeated IDs and raw lines in order', () => fixture(async (source, target) => {
  const lines = ['{}', '{"channel_input_id":42}', '{"channel_input_id":""}', '{"channel_input_id":"a"}',
    '{ "channel_input_id": "\\u0061" }', '{"nested":{"channel_input_id":"b"}}']
  await writeFile(join(source, 'orphan.jsonl'), lines.join('\n') + '\n')
  await convertSessionDirectory(source, target)
  const db = new DatabaseSync(join(target, 'sessions.db'), { readOnly: true })
  try {
    const rows = db.prepare(`SELECT data, receipt FROM session_logs WHERE ${LOG_BY_PHYSICAL} ORDER BY seq`).all('orphan')
    assert.deepEqual(rows.map(row => row.data), lines)
    assert.deepEqual(rows.map(row => row.receipt), [null, null, '', 'a', 'a', null])
  } finally { db.close() }
}))

test('JSONL and exported SQLite produce the same visible group history, pending context and receipt identities', () => fixture(async (source, target) => {
  const state: SessionState = { ...basic('channel-inbox:p:test:qq:room'), physicalIdVersion: 2, segmentIndex: 1,
    channelSource: { version: 1, projectId: 'p', platform: 'qq', connectionId: 'test', conversationId: 'room', kind: 'group' } }
  const row = (id: string) => ({ role: 'user', channel_input_id: id, channel_receipt: true, content: id })
  const projection = async (store: JsonlSessionStore | SqliteSessionStore) => {
    const loaded = await store.getState(state.sessionId)
    assert.ok(loaded)
    const history = new SessionHistory(store, { projectId: 'p', resolveIdentity: id => id,
      liveState: () => loaded, activeHistory: () => undefined, listHistoryStates: async () => [loaded], assertSessionFolder() {} })
    const visible = await history.getHistory(state.sessionId)
    const activation = await history.forActivation(state.sessionId, loaded, false, false)
    return { visible, history: activation.history, pending: activation.groupInbox!.before() }
  }
  const original = new JsonlSessionStore(source)
  let expected
  try {
    await original.saveState(state.sessionId, state)
    await original.createSessionLog(physicalSessionId(state, 0), [row('background'), { role: 'assistant', content: 'old private result' }])
    await original.createSessionLog(physicalSessionId(state), [{ context_reset: true }, row('mention'), row('later'),
      { channel_input_admitted: { id: 'mention', message: { role: 'user', content: 'mention' } } }])
    expected = await projection(original)
    assert.deepEqual(expected.history.map(m => m.content), ['background', 'mention'])
    assert.deepEqual(expected.pending.map(m => m.content), ['later'])
  } finally { original.close() }
  await convertSessionDirectory(source, target, 'p')
  const sqlite = new SqliteSessionStore(target, { readOnly: true })
  try {
    assert.deepEqual(await projection(sqlite), expected)
    for (const id of ['background', 'mention', 'later']) assert.equal(sqlite.hasChannelReceipt(state, id), true)
    assert.equal(sqlite.hasChannelReceipt(state, 'absent'), false)
  } finally { sqlite.close() }
}))
