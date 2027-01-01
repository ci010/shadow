import assert from 'node:assert/strict'
import { appendFile, mkdir, rename, truncate, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'

const id = 'physical'

function withLog(run: (store: JsonlSessionStore, path: string) => Promise<void>): Promise<void> {
  return withTempWorkspace(async dir => {
    const store = new JsonlSessionStore(dir)
    try {
      await store.init()
      await run(store, join(dir, `${id}.jsonl`))
    } finally { store.close() }
  })
}

test('JSONL seeks to physical byte boundaries across split UTF-8, CRLF, blanks and bad rows', () =>
  withLog(async (store, path) => {
    // Split one emoji across the default 64 KiB read boundary, then span two more chunks.
    const prefix = '{"text":"' + 'a'.repeat(65535 - '{"text":"'.length)
    const first = Buffer.from(`${prefix}😀${'汉'.repeat(50000)}"}\r\n`)
    const skipped = Buffer.concat([Buffer.from(' \r\n\nnot-json'), Buffer.from([0xff, 10])])
    const second = Buffer.from('{"b":"中"}\n')
    const last = Buffer.from('\t\r\n{"c":3}\r\n')
    const bytes = Buffer.concat([first, skipped, second, last])
    await writeFile(path, bytes)
    const ends = [first.length, bytes.length - last.length, bytes.length]
    const positions: number[] = []
    const rows = []
    for await (const row of store.readSessionLog(id, { position: p => positions.push(p) })) {
      rows.push(row)
      assert.deepEqual(positions, ends.slice(0, rows.length))
    }
    assert.deepEqual(rows, [JSON.parse(first.toString()), { b: '中' }, { c: 3 }])
    assert.equal(await store.countSessionLog(id), 4)
    for (let i = 0; i < ends.length; i++) {
      positions.length = 0
      const suffix = store.readSessionLog(id, { after: ends[i], strict: i > 0, position: p => positions.push(p) })
      assert.deepEqual(await Array.fromAsync(suffix), rows.slice(i + 1))
      assert.deepEqual(positions, ends.slice(i + 1))
    }
    await assert.rejects(Array.fromAsync(store.readSessionLog(id, { after: -1 })), RangeError)
  }))

test('JSONL never publishes an unterminated cursor or swallows position errors; strict remains strict', () =>
  withLog(async (store, path) => {
    const positions: number[] = []
    const position = (p: number) => positions.push(p)
    const read = (strict = false) => Array.fromAsync(store.readSessionLog(id, { strict, position }))
    assert.deepEqual(await read(), [])
    await assert.rejects(read(true), /ENOENT/)
    for (const [text, error] of [
      ['', /torn/], [' \r\n', /empty/], ['{\n', /Malformed/], ['[]\n', /Invalid/], ['{}\n{"x":2}', /torn/],
    ] as const) {
      await writeFile(path, text)
      await assert.rejects(read(true), error)
      assert.deepEqual(positions, [])
    }
    assert.deepEqual(await read(), [{}, { x: 2 }])
    assert.deepEqual(positions, [3])
    assert.equal(await store.displayLogVersion(id), undefined)
    await appendFile(path, '\n')
    for (const strict of [false, true]) {
      const failure = new Error('stop indexing')
      await assert.rejects(Array.fromAsync(store.readSessionLog(id, {
        strict, position: () => { throw failure },
      })), error => error === failure)
    }
  }))

test('JSONL only preserves display lineage across observed local appends, not replacement or deletion', () =>
  withLog(async (store, path) => {
    const version = () => store.displayLogVersion(id)
    assert.equal(await version(), undefined)
    await writeFile(path, '')
    assert.equal(await version(), undefined)
    await store.createSessionLog(id, [])
    assert.equal(await version(), undefined)
    await store.createSessionLog(id, [{ a: 1 }])
    const [initial, concurrent] = await Promise.all([version(), version()])
    assert.ok(initial)
    assert.deepEqual(initial, concurrent)
    await store.appendMessages(id, [{ role: 'user', content: '问😀', timestamp: new Date().toISOString() }])
    const next = await version()
    assert.ok(next)
    assert.equal(initial.lineage, next.lineage)
    assert.notEqual(initial.stamp, next.stamp)
    await Promise.all([store.appendRawEvents(id, [{ b: 2 }]), store.appendRawEvents(id, [{ c: 3 }])])
    const last = await version()
    assert.ok(last)
    assert.equal(last.lineage, initial.lineage)
    assert.notEqual(last.stamp, next.stamp)
    assert.deepEqual(await version(), last)
    await store.createSessionLog(id, [{ a: 1 }])
    const reset = await version()
    assert.ok(reset)
    assert.notEqual(reset.lineage, last.lineage)
    assert.notEqual(reset.stamp, initial.stamp)
    await store.deleteSessionLog(id)
    assert.equal(await version(), undefined)
    await store.appendRawEvents(id, [{ a: 1 }])
    assert.notEqual((await version())?.lineage, reset.lineage)
    await store.deleteSessionLog(id)
    await mkdir(path)
    assert.equal(await version(), undefined)
  }))

test('JSONL rotates lineage on external changes even if followed by a known append', () =>
  withLog(async (store, path) => {
    await writeFile(path, '{"a":1}\n')
    const version = async () => {
      const result = await store.displayLogVersion(id)
      assert.ok(result)
      return result
    }
    let previous = await version()
    const changed = async () => {
      const current = await version()
      assert.notEqual(current.lineage, previous.lineage)
      assert.notEqual(current.stamp, previous.stamp)
      previous = current
    }
    await writeFile(path, '{"a":2}\n')
    await utimes(path, 100, 100) // distinct even on coarse timestamp filesystems
    await changed()
    await appendFile(path, '{}\n')
    await changed()
    await truncate(path, 8)
    await changed()
    await writeFile(path + '.new', '{"a":3}\n')
    await rename(path + '.new', path)
    await changed()
    await writeFile(path, '{"a":4}\n')
    await utimes(path, 200, 200)
    await store.appendRawEvents(id, [{ b: 1 }])
    await changed()
    await writeFile(path, '{"a":5}\n{"extra":true}\n')
    await store.appendRawEvents(id, [{ b: 'ok' }])
    await changed()
    await appendFile(path, '{')
    assert.equal(await store.displayLogVersion(id), undefined)
    await appendFile(path, '}\n')
    await changed()
  }))
