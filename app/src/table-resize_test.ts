import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))

test('table section churn does not accumulate viewport resize CPU cost', t => {
  const profile = mkdtempSync(join(tmpdir(), 'shadow-table-resize-'))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 5 }))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(desktopRequire('electron'), [
    resolve('desktop/tests/fixtures/table-resize.cjs'), profile,
  ], { env, windowsHide: true, encoding: 'utf8', timeout: 60_000 })
  if (result.error) throw result.error
  const output = result.stdout + result.stderr
  assert.equal(result.status, 0, output)
  const match = /^RESIZE_CPU (.+)$/m.exec(output)
  assert.ok(match, output)
  const { before, after } = JSON.parse(match[1]!)
  t.diagnostic(`Renderer CPU ms/resize: ${before} before, ${after} after 50,000 table sections`)
  // CI010: ~1–10 ms protected, ~300 ms unprotected with eight active scopes.
  assert.ok(after < before + 50, output)
})
