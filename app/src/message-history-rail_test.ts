import assert from 'node:assert/strict'
import test from 'node:test'
import { historyOrdinal, historyRailTop, railWindow, railWindowStart } from './message-history-rail.ts'

test('reading position resolves the containing group across sparse or unmounted history', () => {
  const starts = [4, 10, 300, 507]
  const at = (index: number) => historyOrdinal(starts.length, i => starts[i]!, index)
  assert.equal(at(0), 0)
  assert.equal(at(10), 1)
  assert.equal(at(299), 1)
  assert.equal(at(300), 2)
  assert.equal(at(Infinity), 3)
  starts.unshift(1, 3)
  assert.equal(at(300), 4)
  assert.equal(historyOrdinal(0, () => assert.fail(), 0), -1)
})

test('large histories need logarithmically many lookups', () => {
  let reads = 0
  assert.equal(historyOrdinal(100_000, i => { reads++; return 3 * i }, 31), 10)
  assert.ok(reads <= 17)
})

test('current marker follows both directions inside the unfaded area, clamping at either end', () => {
  const top = (ordinal: number) => historyRailTop(12.5 + 15 * ordinal, 340, 1510)
  assert.equal(top(0), 0)
  assert.equal(top(99), 1170)
  assert.equal(top(51) - top(50), 15)
  assert.equal(top(49) - top(50), -15)
  assert.equal(historyRailTop(28, 340, 70), 0)
})

test('desktop window stays bounded across prepends, with focused and current buttons pinned in order', () => {
  for (const count of [520, 960, 100_000]) {
    for (const top of [0, 323, 4160, count * 15 - 330]) {
      const visible = railWindow(count, railWindowStart(top), 2, count - 3)
      assert.ok(visible.length <= 62)
      assert.deepEqual(visible, [...new Set(visible)].sort((a, b) => a - b))
      assert.ok(visible.includes(2) && visible.includes(count - 3))
      for (let i = Math.floor(top / 15); i < Math.min(count, (top + 340) / 15); i++) assert.ok(visible.includes(i))
    }
  }
  assert.equal(railWindow(500, 200, 50, 50).length, 61)
})
