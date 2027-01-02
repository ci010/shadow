import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BUILTIN_SKILLS_DIR, getBuiltinSkills } from './builtins.ts'
import { MaintenanceGate } from '../agent/learning/maintenance-gate.ts'
import { SkillsManager } from './loader.ts'
import { loadSingleSkill, scanSkillsDirectory } from './parse.ts'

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
    const serial = new Map()
    for (const entry of await fs.readdir(root)) {
      if (entry.startsWith('.')) continue
      const skill = await loadSingleSkill(join(root, entry), entry)
      if (skill) serial.set(skill.meta.name, skill)
    }
    assert.equal(serial.size, 2)
    for (const mode of ['workspace', 'builtin'] as const) {
      assert.deepEqual([...await scanSkillsDirectory(root, mode)], [...serial])
    }
  })
})

test('workspace scan drains the failing batch without opening the next one', { timeout: 5000 }, async t => {
  await withTempWorkspace(async root => {
    for (let i = 0; i < 32; i++) await fs.mkdir(join(root, `skill-${i}`))
    const names = await fs.readdir(root)
    const hold = Promise.withResolvers<void>()
    const batch = Promise.withResolvers<void>()
    let reads = 0, finished = 0
    const reader = t.mock.method(fs, 'readFile', async (path: string) => {
      if (++reads === 16) batch.resolve()
      const first = path === join(root, names[0]!, 'SKILL.md')
      if (!first) await hold.promise
      finished++
      return first ? '---\nname: [\n---\ninvalid' : 'valid'
    })
    syncBuiltinESMExports()
    try {
      const result = assert.rejects(scanSkillsDirectory(root), /flow sequence|flow collection|YAML/i)
      await batch.promise
      assert.equal(reads, 16)
      assert.equal(finished, 1)
      hold.resolve()
      await result
      assert.equal(finished, 16)
      assert.equal(reads, 16)
    } finally {
      hold.resolve()
      reader.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('bulk skill projections use a bounded visibility snapshot and reject a changed fence', async t => {
  await withTempWorkspace(async root => {
    const manager = new SkillsManager(root)
    const entries = new Map(Array.from({ length: 100 }, (_, i) => {
      const name = `item-${i}`
      return [name, { dirPath: join(manager.loadPaths().workspaceDir, name), meta: { name, description: '' }, body: '', isLearned: false }] as const
    }))
    void manager.mutationGeneration
    const status = t.mock.method(MaintenanceGate.prototype, 'status')
    manager.replaceSkills(entries)
    assert.equal(manager.skillNames().length, 100)
    assert.ok(status.mock.callCount() <= 6)
    const fence = t.mock.method(MaintenanceGate.prototype, 'assertView', () => { throw new Error('changed view') })
    assert.throws(() => manager.replaceSkills(new Map()), /changed view/)
    assert.throws(() => manager.availableSkills(), /changed view/)
    fence.mock.restore()
    assert.equal(manager.skillNames().length, 100)
  })
})
