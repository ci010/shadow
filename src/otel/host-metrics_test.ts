import assert from 'node:assert/strict'
import test from 'node:test'
import { startHostMetrics } from './host-metrics.ts'
import { HOST_SAMPLE_SCOPE, OtelStore } from './store.ts'

test('one bounded host sample per minute; shutdown stops writes and retention preserves external series', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const store = new OtelStore(':memory:')
  t.after(() => store.close())
  const old = (name: string) => ({ name, gauge: { dataPoints: [{ timeUnixNano: '1000000', asDouble: 1 }] } })
  store.ingestMetrics({ resourceMetrics: [{ scopeMetrics: [
    { scope: HOST_SAMPLE_SCOPE, metrics: [old('shadow.host.expired'), old('unrelated')] },
    { scope: { name: 'external' }, metrics: [old('shadow.host.external_test')] },
  ] }] })
  const stop = startHostMetrics(store)
  t.after(stop)
  t.mock.timers.tick(59_999)
  assert.equal(store.countMetrics(), 3)
  t.mock.timers.tick(1)
  assert.equal(store.queryMetrics({ name: 'shadow.host.expired' }).length, 0)
  assert.equal(store.queryMetrics({ name: 'shadow.host.external_test' }).length, 1)
  assert.equal(store.queryMetrics({ name: 'unrelated' }).length, 1)
  const rows = store.queryMetrics() as Array<{ time: number; name: string; data: string; attributes: null }>
  const snapshot = rows.filter(row => row.time !== 1)
  assert.ok(snapshot.length >= 9 && snapshot.length <= 11)
  for (const row of snapshot) {
    assert.equal(row.attributes, null)
    const data = JSON.parse(row.data)
    assert.deepEqual(Object.keys(data).sort(), ['asDouble', 'timeUnixNano'])
    assert.ok(Number.isFinite(data.asDouble) && data.asDouble >= 0, row.name)
  }
  stop()
  const count = store.countMetrics()
  t.mock.timers.tick(120_000)
  assert.equal(store.countMetrics(), count)
})

test('host metrics tolerate storage failure and retry without exposing the exception', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const warn = t.mock.method(console, 'warn', () => {})
  let attempts = 0, prunes = 0
  const stop = startHostMetrics({
    ingestMetrics() { if (++attempts <= 2) throw new Error('private'); return 1 },
    pruneHostSamples() { prunes++ },
  })
  t.after(stop)
  for (let i = 0; i < 3; i++) t.mock.timers.tick(60_000)
  assert.equal(attempts, 3)
  assert.equal(prunes, 1)
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0]!.arguments), /private/)
})
