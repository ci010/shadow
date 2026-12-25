import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BUILTIN_SKILLS_DIR, getBuiltinSkills } from './builtins.ts'
import { scanSkillsDirectory } from './parse.ts'

test('overlapping builtin scans share I/O, retry a failed listing and isolate mutable results', async t => {
  const listing = t.mock.method(fs, 'readdir')
  listing.mock.mockImplementationOnce(async () => { throw new Error('temporary listing failure') })
  syncBuiltinESMExports()
  try {
    const empty = await Promise.all([getBuiltinSkills(), getBuiltinSkills()])
    assert.deepEqual(empty.map(snapshot => snapshot.size), [0, 0])
    const [a, b] = await Promise.all([getBuiltinSkills(), getBuiltinSkills()])
    const scans = listing.mock.calls.filter(call => call.arguments[0] === BUILTIN_SKILLS_DIR)
    assert.equal(scans.length, 2)
    const first = a.values().next().value!
    const other = b.get(first.meta.name)!
    const admin = other.meta.admin
    first.meta.admin = !admin
    a.clear()
    assert.ok(b.size > 0)
    assert.equal(other.meta.admin, admin)
  } finally {
    listing.mock.restore()
    syncBuiltinESMExports()
  }
})

test('batched scans preserve serial order and duplicate-name resolution', async () => {
  await withTempWorkspace(async root => {
    for (const entry of ['one', 'two', '.hidden', 'three']) {
      const dir = join(root, entry)
      await fs.mkdir(dir)
      const name = entry === 'three' ? 'unique' : 'shared'
      await fs.writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n${entry}`)
    }
    const serial = await scanSkillsDirectory(root)
    assert.equal(serial.size, 2)
    const batched = await scanSkillsDirectory(root, 'builtin')
    assert.deepEqual([...batched], [...serial])
  })
})
