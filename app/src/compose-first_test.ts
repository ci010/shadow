import assert from 'node:assert/strict'
import { test } from 'node:test'
import { composeCursor, filterComposeProjects, resolveComposeTarget } from './compose-first.ts'

const a = { id: 'one', name: 'Alpha', createdAt: '' }
const b = { id: 'two', name: '项目', createdAt: '' }
const folder = { id: 'repo', name: 'Repo', path: '/repo', createdAt: '', projectId: a.id }

test('only an unambiguous project can be inferred, never a folder', () => {
  assert.equal(resolveComposeTarget([]), undefined)
  assert.equal(resolveComposeTarget([a, b]), undefined)
  assert.deepEqual(resolveComposeTarget([a]), { projectId: a.id })
})

test('explicit targets survive reordering but not removal or folder scope mismatch', () => {
  const target = { projectId: a.id, folder }
  assert.equal(resolveComposeTarget([b, a], target), target)
  assert.equal(resolveComposeTarget([b], target), undefined)
  assert.equal(resolveComposeTarget([b], { projectId: b.id, folder }), undefined)
  assert.deepEqual(resolveComposeTarget([a, b], { projectId: b.id }), { projectId: b.id })
})

test('project search matches names and identifiers without changing catalog order', () => {
  for (const [query, expected] of [[' ALP ', [a]], ['TWO', [b]], ['项目', [b]], ['', [b, a]], ['missing', []]] as const) {
    assert.deepEqual(filterComposeProjects([b, a], query), expected)
  }
})

test('cursor wraps from the current identity and recovers only on navigation', () => {
  assert.equal(composeCursor([], undefined, 1), undefined)
  assert.equal(composeCursor(['b', 'a'], 'a', 1), 'b')
  assert.equal(composeCursor(['a', 'b'], 'a', -1), 'b')
  assert.equal(composeCursor(['a', 'b'], 'gone', 1), 'a')
  assert.equal(composeCursor(['a', 'b'], undefined, -1), 'b')
})
