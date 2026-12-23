import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { projectDataPaths } from '../utils/data-paths.ts'
import { deleteSource, initSource, pageForLine, readSource, stageSource } from './source.ts'

const message = JSON.stringify({ type: 'user.message', data: { content: 'hello 👋' } })
const start = JSON.stringify({ type: 'session.start', data: { sessionId: 'external', context: { cwd: '/repo/sub' } } })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
function stage(home: string, raw: string, workspaceYaml?: string, sourceKey?: string) {
  const bytes = Buffer.from(raw)
  let pos = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pos >= bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(pos, pos + 8191))
      pos += 8191
    },
  })
  return stageSource(home, 'p', stream, { signal: new AbortController().signal, sourceKey, workspaceYaml })
}

test('pages survive reopen including bad rows, blank rows, BOM, NUL, split UTF-8 and duplicates', () => withTempWorkspace(async home => {
  const prefix = '\ufeffbad\0\r\n\n'
  const raw = prefix + 'x'.repeat(65535 - Buffer.byteLength(prefix)) + '🌈汉'.repeat(30000) + `\n{}\n${message}\n${message}\n`
  const source = await stage(home, raw)
  const { id, info, projection } = source
  assert.equal(info.rawOnly, false)
  assert.equal(info.sourceLines, 6)
  assert.equal(info.sourceBytes, Buffer.byteLength(raw))
  assert.equal(info.rawHash, sha(raw))
  assert.equal(id, sha('p\0' + raw))
  assert.deepEqual(projection.events.map(e => e.line), [5, 6])
  const path = join(home, 'imports.db')
  let db = new DatabaseSync(path)
  try {
    initSource(db)
    db.exec('BEGIN')
    await source.persist(db)
    db.exec('ROLLBACK')
    assert.equal(readSource(db, 'p', id, 1), undefined)
    await source.persist(db)
  } finally {
    db.close()
    source.dispose()
  }
  assert.deepEqual(readdirSync(projectDataPaths(home).tmp), [])
  db = new DatabaseSync(path)
  try {
    initSource(db)
    const count = readSource(db, 'p', id, 1)!.pages
    assert.ok(count > 3)
    let combined = ''
    for (let i = 1; i <= count; i++) {
      const page = readSource(db, 'p', id, i)!
      assert.equal(page.pages, count)
      assert.equal(page.startLine, combined.split('\n').length)
      assert.ok(Buffer.byteLength(page.text) <= 65539)
      combined += page.text
    }
    assert.equal(combined, raw)
    assert.equal(pageForLine(db, 'p', id, 3), 1)
    assert.equal(pageForLine(db, 'p', id, 6), count)
    assert.equal(readSource(db, 'other', id, 1), undefined)
    assert.equal(readSource(db, 'p', id, 0), undefined)
    assert.equal(readSource(db, 'p', id, count + 1), undefined)
    deleteSource(db, 'other', id)
    assert.ok(readSource(db, 'p', id, 1))
    deleteSource(db, 'p', id)
    assert.equal(readSource(db, 'p', id, count), undefined)
  } finally { db.close() }
}))

test('large files and excess events retain a bounded handoff tail with original line numbers', () => withTempWorkspace(async home => {
  const tool = JSON.stringify({ type: 'tool.execution_complete', data: { result: 'a'.repeat(8 * 1024 * 1024) } })
  const generated = JSON.stringify({ type: 'user.message', data: { source: 'system', content: 'ignore' } })
  const raw = [start, tool, message, generated].join('\n')
  const source = await stage(home, raw)
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(source.info.rawOnly, true)
    assert.equal(source.info.sourceFolder, '/repo/sub')
    assert.deepEqual(source.projection.events, [{ kind: 'user', text: 'hello 👋', line: 3 }])
    initSource(db)
    await source.persist(db)
    const hash = createHash('sha256')
    let page = 1
    for (;;) {
      const result = readSource(db, 'p', source.id, page++)
      if (!result) break
      hash.update(result.text)
    }
    assert.equal(hash.digest('hex'), sha(raw))
  } finally { source.dispose(); db.close() }
  const long = JSON.stringify({ type: 'assistant.message', data: { content: 'x'.repeat(5000) } })
  const many = await stage(home, (message + '\n').repeat(20000) + long)
  try {
    assert.equal(many.info.rawOnly, true)
    assert.equal(many.projection.events.length, 16)
    assert.equal(many.projection.truncated, 1)
    assert.equal(many.projection.events.at(-1)?.line, 20001)
  } finally { many.dispose() }
}))

test('metadata is limited to start and top-level workspace hints; conflicts remain unresolved', () => withTempWorkspace(async home => {
  const tool = JSON.stringify({ type: 'tool.execution_start', data: { cwd: '/tool', context: { cwd: '/other' } } })
  const inspect = async (text: string, yaml?: string, key?: string) => {
    const s = await stage(home, text, yaml, key)
    s.dispose()
    return s
  }
  const raw = `${tool}\n${start}`
  const yaml = 'cwd: /repo/sub\ngit_root: /repo\nid: external'
  const first = await inspect(raw, yaml, 'one')
  assert.equal(first.info.sourceFolder, '/repo/sub')
  assert.equal(first.info.sourceSessionId, 'external')
  assert.equal(first.info.rawOnly, true)
  assert.notEqual(first.id, (await inspect(raw, yaml, 'two')).id)
  assert.notEqual(first.id, (await inspect(raw, undefined, 'one')).id)
  assert.equal(first.id, (await inspect(raw, yaml, 'one')).id)
  const conflict = await inspect(raw, 'cwd: /different\nid: other')
  assert.equal(conflict.info.folderConflict, true)
  assert.equal(conflict.info.sourceFolder, undefined)
  assert.equal(conflict.info.sourceSessionId, undefined)
  assert.equal(conflict.info.metadataWarning, true)
  assert.equal((await inspect(tool, 'context:\n  cwd: /nested')).info.sourceFolder, undefined)
  assert.equal((await inspect(tool, 'git_root: C:\\repo')).info.sourceFolder, 'C:\\repo')
  for (const invalid of ['cwd: null', 'a: &x /repo\ncwd: *x', 'cwd: !custom /repo', 'cwd: /one\ncwd: /two', 'cwd: ' + 'x'.repeat(65536)]) {
    const { info } = await inspect(tool, invalid)
    assert.equal(info.sourceFolder, undefined)
    assert.equal(info.metadataWarning, true)
  }
}))

test('empty input still has a page; invalid UTF-8 and aborted pending reads clean up', () => withTempWorkspace(async home => {
  const empty = await stage(home, '')
  const db = new DatabaseSync(':memory:')
  try {
    initSource(db)
    await empty.persist(db)
    assert.equal(empty.info.sourceLines, 0)
    assert.deepEqual(readSource(db, 'p', empty.id, 1), { text: '', pages: 1, startLine: 1 })
  } finally { empty.dispose(); db.close() }
  const controller = new AbortController()
  const bad = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Uint8Array.of(0xf0)); c.close() } })
  await assert.rejects(stageSource(home, 'p', bad, { signal: controller.signal }), /unsupported_format/)
  let cancelled = false
  const pending = stageSource(home, 'p', new ReadableStream({ cancel() { cancelled = true } }), { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.ok(cancelled)
  assert.deepEqual(readdirSync(projectDataPaths(home).tmp), [])
}))
