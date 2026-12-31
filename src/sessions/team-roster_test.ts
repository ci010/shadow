import assert from 'node:assert/strict'
import { test } from 'node:test'
import { teamMember, teamSnapshot } from './team-roster.ts'
import { runtimeContextEvent } from './runtime-context-event.ts'

test('team snapshots stay bounded, deduplicate, refresh and clear', async () => {
  const owner = 'web:owner'
  const members = Array.from({ length: 30 }, (_, i) => teamMember({
    sessionId: `web:member-${i}`, segmentIndex: 0, topic: `Analyst ${i}`, description: 'A'.repeat(4000), focus: 'Review',
  }, { model: 'fixture', effort: 'high' }))
  const snapshot = teamSnapshot(owner, members)
  assert.ok(snapshot.length < 4100)
  assert.match(snapshot, /web:member-0/)
  assert.match(snapshot, /Partial list/)
  assert.doesNotMatch(snapshot, /web:member-29/)
  const first = await runtimeContextEvent([], 'team', snapshot, '.')
  assert.ok(first)
  assert.equal(await runtimeContextEvent([first], 'team', teamSnapshot(owner, members), '.'), undefined)
  members[0].focus = 'Testing'
  assert.ok(await runtimeContextEvent([first], 'team', teamSnapshot(owner, members), '.'))
  const empty = teamSnapshot(owner, [])
  assert.equal(await runtimeContextEvent([], 'team', empty, '.'), undefined)
  const clear = await runtimeContextEvent([first], 'team', empty, '.')
  assert.ok(clear)
  assert.equal(await runtimeContextEvent([first, clear], 'team', empty, '.'), undefined)
})
