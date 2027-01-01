import assert from 'node:assert/strict'
import { test } from 'node:test'
import { architectureMetrics } from './architecture-metrics.ts'
import type { Graph } from './check-architecture.ts'

const a = 'src/a/one.ts', b = 'src/a/two.ts', c = 'src/b/three.ts', d = 'src/index.ts'

function fixture() {
  const source: Graph = new Map([
    [a, new Set([b, b, 'node:path'])], [b, new Set([a, c])], [c, new Set([c])], [d, new Set<string>()],
  ])
  const runtime: Graph = new Map([[a, new Set([b])], [b, new Set([c])], [c, new Set<string>()], [d, new Set<string>()]])
  return { source, runtime }
}

test('directed metrics count internal pairs, including loops as edges but never as self reachability', () => {
  const { source, runtime, sourceHotspots } = architectureMetrics(fixture())
  assert.deepEqual(source, {
    files: 4, edges: 4, crossDirectoryEdges: 1, directedQ: 0.25, largestScc: 2, multiNodeSccs: 1,
    reachablePairs: 4, pc: 4 / 12,
    byDirectory: {
      a: { internal: 2, incoming: 0, outgoing: 1, boundary: 1, conductance: 1 / 3 },
      b: { internal: 1, incoming: 1, outgoing: 0, boundary: 1, conductance: 1 / 3 },
      '(root)': { internal: 0, incoming: 0, outgoing: 0, boundary: 0, conductance: 0 },
    },
  })
  assert.equal(runtime.reachablePairs, 3)
  assert.equal(runtime.largestScc, 1)
  assert.equal(runtime.directedQ, 0)
  assert.equal(sourceHotspots, undefined)
})

test('empty and single-file graphs use finite zero conventions', () => {
  const { source, runtime } = architectureMetrics({ source: new Map(), runtime: new Map([[a, new Set([a])]]) })
  assert.equal(source.largestScc, 0)
  assert.equal(source.directedQ, 0)
  assert.equal(source.pc, 0)
  assert.equal(runtime.pc, 0)
  assert.equal(runtime.multiNodeSccs, 0)
  assert.equal(runtime.byDirectory.a.conductance, 0)
})

test('counterfactual removes only a validated internal edge wherever present, without mutation', () => {
  const graphs = fixture()
  const original = structuredClone(graphs)
  const cut = architectureMetrics(graphs, { without: `${b}:${a}`, hotspots: true })
  assert.equal(cut.source.largestScc, 1)
  assert.deepEqual(cut.sourceHotspots, [])
  assert.deepEqual(cut.runtime, architectureMetrics(graphs).runtime)
  const both = architectureMetrics(graphs, { without: `${b}:${c}` })
  assert.equal(both.source.reachablePairs, 2)
  assert.equal(both.runtime.reachablePairs, 1)
  for (const without of [`${a}:${c}`, `${a}:node:path`, a, `${a}:${b}:`]) {
    assert.throws(() => architectureMetrics(graphs, { without }), /internal edge/)
  }
  assert.deepEqual(graphs, original)
})

test('source hotspots rank global reductions and respect the next-largest SCC', () => {
  const source: Graph = new Map([
    [a, new Set([b])], [b, new Set([c])], [c, new Set([a, d])], [d, new Set([c])],
  ])
  const rank = () => architectureMetrics({ source, runtime: new Map() }, { hotspots: true }).sourceHotspots!
  assert.deepEqual(rank().map(row => row.reduction), [2, 2, 2, 1, 1])
  assert.deepEqual(rank()[0], { edge: `${a}:${b}`, runtimeEdge: false, largestSccAfter: 2, reduction: 2 })
  const both = architectureMetrics({ source, runtime: fixture().runtime }, { hotspots: true })
  assert.equal(both.sourceHotspots![0].runtimeEdge, true)
  source.set('x', new Set(['y'])).set('y', new Set(['z'])).set('z', new Set(['x']))
  assert.deepEqual(rank().map(row => row.reduction), [1, 1, 1, 1, 1])
  source.get('z')!.add('w')
  source.set('w', new Set(['z']))
  assert.deepEqual(rank(), [])
})
