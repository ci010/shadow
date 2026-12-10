import assert from 'node:assert/strict'
import test from 'node:test'
import { PROJECT_TAB_TINT_COUNT, projectTabTintIndex } from './project-tab-tint.ts'

test('projectTabTintIndex returns a stable slot within palette bounds', () => {
  const ids = ['default', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']
  for (const id of ids) {
    const slot = projectTabTintIndex(id)
    assert.equal(Number.isInteger(slot), true)
    assert.equal(slot >= 0 && slot < PROJECT_TAB_TINT_COUNT, true)
    assert.equal(projectTabTintIndex(id), slot)
  }
  assert.ok(new Set(ids.map(projectTabTintIndex)).size > 1)
})
