import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { withTempWorkspace } from '../src/testing/workspace.ts'
import { checkArchitecture, checkBoundaries } from './check-architecture.ts'

test('backend build graph respects domain boundaries and has no runtime cycles', () => {
  const report = checkArchitecture()
  assert.deepEqual(report.violations, [], report.violations.join('\n'))
})

test('learning pipelines belong to agent/learning, not the slash-command adapter', async () => {
  const handler = await readFile(new URL('../src/slash-commands/handlers/learn.ts', import.meta.url), 'utf8')
  assert(!/\bfunction\s+(?:triggerReflectorFlush|computeSessionDiff|writeWatermark)\b/.test(handler))
})

test('build roots, type-only edges, .js re-exports and dynamic imports are distinguished', () => withTempWorkspace(async root => {
  const files: Record<string, string> = {
    'package.json': '{"type":"module"}',
    'tsconfig.build.json': JSON.stringify({ compilerOptions: { module: 'NodeNext', noEmit: true, types: [], noLib: true },
      include: ['src/**/*.ts'], exclude: ['src/**/*_test.ts'] }),
    'src/a.ts': `export { b } from './b.js'`,
    'src/b.ts': `export const b = () => import('./a.ts')`,
    'src/sessions/ports.ts': `import type { State } from './session-manager.ts'; export type Reader = () => State`,
    'src/sessions/session-manager.ts': `export type State = import('./ports.ts').Reader`,
    'src/ignored_test.ts': `import 'electron'`,
  }
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), contents)
  }
  const report = checkArchitecture(root)
  assert.equal(report.files, 4)
  assert.deepEqual(report.source, { edges: 4, managerImporters: 1 })
  assert.deepEqual(report.runtime, { edges: 2, managerImporters: 0 })
  assert.equal(report.violations.length, 2)
  assert.match(report.violations.join('\n'), /Runtime cycle: .*a\.ts.*b\.ts|Runtime cycle: .*b\.ts.*a\.ts/)
  assert.match(report.violations.join('\n'), /Session contracts depend on their implementation/)
}))

test('forbidden imports report both ends of the offending edge', () => {
  const source = new Map([
    ['src/execution/job.ts', new Set(['src/gateway/types.ts', 'hono/body-limit'])],
    ['src/tools/tool.ts', new Set(['src/agent/app.ts', 'electron', 'vue', 'app/src/ui.ts'])],
    ['src/runtime/main/host.ts', new Set(['src/index.ts'])],
    ['src/bots/input.ts', new Set(['src/runtime/main/host.ts'])],
    ['src/sessions/session-history.ts', new Set(['src/sessions/session-manager.ts'])],
    ['src/sessions/task-coordinator.ts', new Set(['src/sessions/session-manager.ts'])],
    ['src/tools/call.ts', new Set(['src/tools/subagent.ts'])],
    ['src/providers/provider.ts', new Set(['src/tools/tool.ts', 'src/agent/native-tools.ts', 'src/sessions/response-context.ts'])],
    ['src/sessions/session-store.ts', new Set(['src/sessions/team.ts', 'src/sessions/fresh-automation-state.ts', 'src/tools/shell.ts', 'src/agent/context/sub-override.ts'])],
  ])
  const runtime = new Map([
    ['src/sessions/ports.ts', new Set(['src/tools/tool.ts'])],
    ['src/tools/tool.ts', new Set(['src/sessions/session-manager.ts'])],
  ])
  const failures = checkBoundaries(source, runtime)
  for (const [file, targets] of source) for (const target of targets) {
    assert.ok(failures.some(error => error.includes(`${file} -> ${target}`)))
  }
  assert.ok(failures.some(error => error.includes('no runtime imports')))
  assert.ok(failures.some(error => error.includes('src/tools/tool.ts -> src/sessions/session-manager.ts')))
})
