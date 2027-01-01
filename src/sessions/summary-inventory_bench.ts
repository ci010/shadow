/** pnpm exec node --import tsx src/sessions/summary-inventory_bench.ts [rows] [rounds]
 * Synthetic, warmed server inventory + WS diff. Excludes stores, auth and network.
 * Every iteration still reads fresh settings and live dependencies for all rows. */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { projectionBaseline, projectionPayload, projectionRevision } from '../realtime/projections.ts'
import { createSessionInventoryReader } from './routes.ts'
type InventorySource = Parameters<typeof createSessionInventoryReader>[0]

const size = Number(process.argv[2] ?? 10000)
const rounds = Number(process.argv[3] ?? 50)
if (![size, rounds].every(n => Number.isSafeInteger(n) && n >= 1)) throw Error('positive integer arguments required')
const topic = { kind: 'session-summary', projectId: 'fixture', scope: 'navigation' } as const
const states = Array.from({ length: size }, (_, i) => ({
  projectId: topic.projectId, sessionId: `web:${i}`, topic: `Title ${i}`, segmentIndex: 0,
  mode: 'session', agentType: 'general', lastActivityAt: '2026-01-01T00:00:00Z',
}))
let reads = 0
const reader = createSessionInventoryReader({
  projectId: topic.projectId, listSummaryStates: async () => states, inputs: new Map(),
  isWaitingForCall: () => false,
  getSessionInferenceDefaults() {
    reads++
    return { contextWindow: 4096, model: 'fixture', thinking: false, reasoningEffort: undefined }
  },
} as unknown as InventorySource, { sidebarConnections: () => [] })
const read = () => reader(true, topic.scope)
let previous = projectionBaseline(await read())
function stats(samples: number[]) {
  samples.sort((a, b) => a - b)
  return { p50: +samples[Math.floor(samples.length / 2)]!.toFixed(3), p95: +samples[Math.floor(samples.length * .95)]!.toFixed(3) }
}
for (const scenario of ['unchanged', 'single-row', 'first-row', 'last-row'] as const) {
  const inventory: number[] = [], baseline: number[] = [], delta: number[] = [], total: number[] = []
  for (let i = 0; i < rounds + 15; i++) {
    const index = scenario === 'first-row' ? 0 : scenario === 'last-row' ? size - 1 : (i * 7919) % size
    if (scenario !== 'unchanged') states[index]!.topic = `${scenario}-${i}`
    reads = 0
    const start = performance.now()
    const data = await read()
    const pulled = performance.now()
    const next = projectionBaseline(data, previous)
    const hashed = performance.now()
    const diff = next === previous ? undefined : projectionPayload(topic, next.data, previous, next.revision)
    const end = performance.now()
    assert.equal(reads, size)
    if (scenario === 'unchanged') assert.equal(next, previous)
    else {
      assert(diff?.event === 'delta')
      assert.equal(diff.upsert.length, 1)
      assert.equal(diff.upsert[0], data.sessions[index])
      assert.equal(diff.removed.length, 0)
    }
    if (i >= 15) {
      inventory.push(pulled - start); baseline.push(hashed - pulled); delta.push(end - hashed); total.push(end - start)
    }
    previous = next
  }
  assert.equal(previous.revision, projectionRevision(previous.data))
  console.log(JSON.stringify({ scenario, size, rounds, inventoryMs: stats(inventory), baselineMs: stats(baseline), deltaMs: stats(delta), totalMs: stats(total) }))
}
