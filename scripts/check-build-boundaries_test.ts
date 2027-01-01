import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../src/testing/workspace.ts'
import { checkBuildBoundaries, checkNeutralModules } from './check-build-boundaries.ts'

test('Vue and desktop use neutral shared modules, including their transitive type references', () => {
  const report = checkBuildBoundaries()
  assert.deepEqual(report.violations, [], report.violations.join('\n'))
  assert.ok(report.files.includes('src/sessions/recovery-contract.ts'))
  assert.ok(report.files.includes('desktop/src/bootstrap/contract.ts'))
  assert.ok(!report.files.includes('src/sessions/session-manager.ts'))
  assert.ok(!report.files.includes('desktop/src/bootstrap/coordinator.ts'))
})

test('contracts can share data and parsers, but not reach a host via a type query or re-export', () => withTempWorkspace(async root => {
  const fixtures = {
    'src/shape.ts': `export type Item = { name: string }`,
    'src/parse.ts': `import type { Item } from './shape.ts'; export const name = (item: Item) => item.name`,
    'desktop/src/wire.ts': `export { name } from '../../src/parse.js'`,
    'src/host.ts': `export type File = import('node:fs').Stats; export const pid = process.pid`,
    'src/alias.ts': `export type { File } from './host.ts'`,
    'src/ambient.ts': `export const bytes = (input: string) => Buffer.byteLength(input)`,
    'src/shell.ts': `import type { PowerMonitor } from 'electron'; export type State = PowerMonitor`,
    'app/src/private.ts': `export interface Private { id: string }`,
    'src/leak.ts': `export type { Private } from '../app/src/private.ts'`,
  }
  for (const [file, text] of Object.entries(fixtures)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), text)
  }
  assert.deepEqual(checkNeutralModules(root, ['desktop/src/wire.ts']), {
    files: ['desktop/src/wire.ts', 'src/parse.ts', 'src/shape.ts'], violations: [],
  })
  const bad = checkNeutralModules(root, ['src/alias.ts', 'src/shell.ts', 'src/leak.ts', 'src/ambient.ts'])
  const messages = bad.violations.join('\n')
  assert.match(messages, /src\/host.ts -> node:fs/)
  assert.match(messages, /src\/shell.ts -> electron/)
  assert.match(messages, /app\/src\/private.ts/)
  // A package can introduce ambient Node globals. Either diagnostic must fail the check.
  assert.match(messages, /Node or Electron types|src\/ambient.ts TS\d+.*Buffer/)
}))
