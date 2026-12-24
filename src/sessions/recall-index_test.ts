import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { RecallIndex } from './recall-index.ts'

test('day projection upgrades a caught-up journal once, preserving lifetime counts and conversation-only evidence', async () => {
  await withTempWorkspace(async root => {
    const journal = join(root, 'synthetic.jsonl')
    const db = new DatabaseSync(':memory:')
    try {
      const base = { version: 2, origin: 'conversation', source: 'skill', day: '2026-02-01', entry: 'example' }
      const rows = [{}, {}, { origin: 'unknown' }, { origin: 'excluded' }, { version: undefined },
        { source: 'active' }, { day: '2026-02-30' }].map((patch, i) => ({ ...base, entry: i < 2 ? base.entry : `other-${i}`, ...patch, id: String(i) }))
      writeFileSync(journal, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
      const original = new RecallIndex(db, journal)
      await original.replay(() => false)
      const before = original.usageSummary(true)
      db.exec('DROP TABLE skill_read_day') // pre-upgrade database with a durable cursor
      const upgraded = new RecallIndex(db, journal)
      await upgraded.replay(() => false)
      assert.deepEqual(upgraded.usageSummary(true), before)
      assert.equal(db.prepare('SELECT count(*) AS n FROM skill_read_day').get()?.n, 1)
      assert.ok(upgraded.skillReadBetween('example', '2026-02-01', '2026-02-02'))
      assert.ok(!upgraded.skillReadBetween('example', '2026-01-31', '2026-02-01'))
      const again = new RecallIndex(db, journal)
      assert.ok(Number(db.prepare('SELECT offset FROM recall_cursor').get()?.offset) > 0)
      again.record('live', 'skill', 'conversation')
      assert.ok(again.skillReadBetween('live', '2000-01-01', '3000-01-01'))
    } finally { db.close() }
  })
})
