import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { benchmarkBotRouting } from './benchmark-bot-routing.ts'

function run(...args: string[]) {
  const script = fileURLToPath(new URL('./benchmark-input-routing.ts', import.meta.url))
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], { encoding: 'utf8' })
}

test('Web routing benchmark emits JSON and excludes startup and warmup from per-route counts', () => {
  const { status, stdout, stderr } = run('--sizes', '1,12', '--warmup', '2', '--iterations', '3')
  assert.equal(status, 0, stderr)
  const { warmup, iterations, results } = JSON.parse(stdout)
  assert.equal(warmup, 2)
  assert.equal(iterations, 3)
  assert.deepEqual(results.map((row: { size: number }) => row.size), [1, 12])
  for (const { medianMs, p95Ms, callsPerRoute } of results) {
    assert.ok(Number.isFinite(medianMs) && medianMs >= 0)
    assert.ok(Number.isFinite(p95Ms) && p95Ms >= medianMs)
    assert.deepEqual(callsPerRoute, { listSessions: 0, listRetiredSessions: 0, 'directory.inputListeners': 0, 'deployments.list': 0, getSessionState: 2 })
  }
})

test('zero measured iterations cannot produce an empty sample summary', () => {
  const { status, stdout, stderr } = run('--iterations', '0')
  assert.notEqual(status, 0)
  assert.equal(stdout, '')
  assert.match(stderr, /--iterations requires integers >= 1/)
})

test('BOT routes verify each package once at selection and once at handler admission', async () => {
  const result = await benchmarkBotRouting(2, 1, 3)
  assert.equal(result.readsPerRoute, 4)
  assert.ok(result.p95Ms >= result.medianMs && result.medianMs >= 0)
})
