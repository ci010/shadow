import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { parseCopilot } from './copilot.ts'
import { initSource } from './source.ts'
import { buildTimeline, deleteTimeline, initTimeline, readTimeline } from './timeline.ts'

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initSource(db)
  initTimeline(db)
  db.exec('BEGIN')
  const insert = db.prepare("INSERT INTO copilot_source_pages VALUES ('p','id',?,?,?)")
  let page = 0, line = 1
  function append(text: string) {
    insert.run(++page, line, Buffer.from(text))
    for (const _ of text.matchAll(/\n/g)) line++
  }
  return { db, append, read: (page = 1, query = '') => readTimeline(db, 'p', 'id', page, query) }
}

function row(type: string, data: unknown) { return JSON.stringify({ type, data }) }

test('indexes more than 8 MiB of events and pages literal matches with stable global indices', async t => {
  const { db, append, read } = fixture(t)
  const text = 'x'.repeat(60_000)
  for (let i = 0; i < 150; i++) {
    const raw = row('user.message', { content: `${i} ${text}${i % 2 ? 'Äbc%_' : ''}` })
    append(raw.slice(0, 22))
    append(raw.slice(22) + '\r\n')
  }
  assert.equal((await buildTimeline(db, 'p', 'id')).count, 150)
  assert.equal((await read())?.events.length, 20)
  assert.equal((await read(8))?.events.at(-1)?.line, 150)
  assert.deepEqual((await read(9)), { total: 150, events: [] })
  const first = (await read(1, 'äBc%_'))!
  assert.equal(first.total, 75)
  assert.equal(first.events[0].index, 1)
  const last = (await read(4, 'ÄBC%_'))!
  assert.equal(last.events.length, 15)
  assert.equal(last.events[0].index, 121)
  assert.equal((await read(0)), undefined)
  assert.equal(await readTimeline(db, 'other', 'id', 1, ''), undefined)
  append(row('assistant.message', { content: 'äbc%_' }))
  await buildTimeline(db, 'p', 'id')
  assert.equal((await read(4, 'äbc%_'))?.total, 76)
  deleteTimeline(db, 'p', 'id')
  assert.equal((await read()), undefined)
})

test('pairs both directions, enriches duplicate requests and retains malformed-line offsets like parseCopilot', async t => {
  const { db, append, read } = fixture(t)
  const log = [
    '\uFEFF' + row('assistant.message', { content: 'answer' }), '', '{bad',
    row('tool.execution_complete', { toolCallId: 'A\0B', error: 'DENIED' }),
    row('assistant.message', { toolRequests: [{ toolCallId: 'A\0B' }, { name: 'run', toolCallId: 'C' }] }),
    row('tool.execution_start', { toolName: 'Scan', toolCallId: 'A\0B', arguments: { path: '🛠' } }),
    row('tool.execution_complete', { toolCallId: 'C', success: true }),
    row('tool.execution_complete', { toolCallId: 'C', success: false }),
    row('tool.execution_complete', { toolCallId: 'orphan' }),
    row('tool.execution_start', { toolName: 'read' }),
    row('user.message', { content: 'first\n question' }),
  ].join('\n')
  append(log)
  const { events, ...summary } = parseCopilot(log)
  assert.deepEqual(await buildTimeline(db, 'p', 'id'), { count: events.length, ...summary })
  assert.deepEqual((await read())?.events, events.map((event, index) => ({ ...event, index })))
  assert.equal((await read(1, 'sCaN'))?.total, 2)
  assert.equal((await read(1, 'a\0b'))?.total, 2)
  assert.equal((await read(1, 'denied'))?.events[0].index, 1)
})

test('skips an oversized physical line, clips long text, and continues past the old event limit', async t => {
  const { db, append, read } = fixture(t)
  for (let i = 0; i < 257; i++) append('x'.repeat(65_536))
  append(row('user.message', { content: 'not a separate row' }) + '\n')
  append(row('assistant.message', { content: 'x'.repeat(65_534) + '🙂b' }) + '\n')
  for (let i = 0; i < 20_001; i++) append(row('tool.execution_start', { toolCallId: `id-${i}` }) + '\n')
  append(row('tool.execution_complete', { toolCallId: 'id-0', success: true }))
  const result = await buildTimeline(db, 'p', 'id')
  assert.equal(result.count, 20_003)
  assert.equal(result.skipped, 1)
  assert.equal(result.truncated, 2)
  assert.equal(result.incomplete, 20_000)
  const first = (await read())!.events
  assert.equal(first[0].line, 2)
  assert.equal(first[0].text, 'x'.repeat(65_534) + '…')
  assert.equal(first[1].status, 'success')
  assert.equal((await read(1001))?.events.at(-1)?.line, 20_004)
})

test('large indexing yields to unrelated work and respects cancellation before publication', async t => {
  const { db, append, read } = fixture(t)
  const record = row('assistant.message', { content: 'y'.repeat(8192) }) + '\n'
  for (let i = 0; i < 2048; i++) append(record)
  const controller = new AbortController()
  const tick = setImmediate(() => controller.abort())
  try {
    await assert.rejects(buildTimeline(db, 'p', 'id', controller.signal), { name: 'AbortError' })
    db.exec('ROLLBACK')
    assert.equal(await read(), undefined)
  } finally { clearImmediate(tick) }
})
