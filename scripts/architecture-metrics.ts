import { parseArgs } from 'node:util'
import { type Graph, loadArchitectureGraphs } from './check-architecture.ts'

function directory(file: string) {
  const parts = file.split('/')
  return parts.length > 2 ? parts[1] : '(root)'
}

// Tarjan: only follow edges whose target is in the selected file set.
function components(graph: Graph, skipFrom?: string, skipTo?: string) {
  const index = new Map<string, number>(), low = new Map<string, number>()
  const stack: string[] = [], active = new Set<string>()
  const groups: string[][] = []
  function visit(file: string) {
    index.set(file, index.size)
    low.set(file, index.get(file)!)
    active.add(file)
    stack.push(file)
    for (const target of graph.get(file)!) {
      if (!graph.has(target) || (file === skipFrom && target === skipTo)) continue
      if (!index.has(target)) {
        visit(target)
        low.set(file, Math.min(low.get(file)!, low.get(target)!))
      } else if (active.has(target)) {
        low.set(file, Math.min(low.get(file)!, index.get(target)!))
      }
    }
    if (low.get(file) !== index.get(file)) return
    const group: string[] = []
    while (active.has(file)) {
      const member = stack.pop()!
      active.delete(member)
      group.push(member)
    }
    groups.push(group)
  }
  for (const file of graph.keys()) if (!index.has(file)) visit(file)
  return groups.sort((a, b) => b.length - a.length)
}

function reachablePairs(graph: Graph) {
  let pairs = 0
  for (const start of graph.keys()) {
    const seen = new Set([start])
    for (const file of seen) {
      for (const target of graph.get(file)!) if (graph.has(target)) seen.add(target)
    }
    pairs += seen.size - 1
  }
  return pairs
}

function measure(graph: Graph, groups: string[][]) {
  const directories = new Map<string, { internal: number, incoming: number, outgoing: number }>()
  for (const file of graph.keys()) directories.set(directory(file), { internal: 0, incoming: 0, outgoing: 0 })
  let edges = 0, crossDirectoryEdges = 0
  for (const [file, targets] of graph) {
    const from = directories.get(directory(file))!
    for (const target of targets) {
      if (!graph.has(target)) continue
      edges++
      const to = directories.get(directory(target))!
      if (from === to) from.internal++
      else {
        from.outgoing++
        to.incoming++
        crossDirectoryEdges++
      }
    }
  }
  let expected = 0
  const byDirectory = Object.fromEntries([...directories.keys()].sort().map(name => {
    const { internal, incoming, outgoing } = directories.get(name)!
    expected += (internal + incoming) * (internal + outgoing)
    const boundary = incoming + outgoing
    const volume = 2 * internal + boundary
    const denominator = Math.min(volume, 2 * edges - volume)
    const conductance = denominator ? boundary / denominator : 0
    return [name, { internal, incoming, outgoing, boundary, conductance }] as const
  }))
  const directedQ = edges ? ((edges - crossDirectoryEdges) * edges - expected) / (edges * edges) : 0
  const files = graph.size, pairs = reachablePairs(graph)
  return {
    files, edges, crossDirectoryEdges, directedQ, largestScc: groups[0]?.length ?? 0,
    multiNodeSccs: groups.filter(group => group.length > 1).length,
    reachablePairs: pairs, pc: files > 1 ? pairs / (files * (files - 1)) : 0, byDirectory,
  }
}

function hotspots(source: Graph, runtime: Graph, groups: string[][]) {
  const ranking: { edge: string, runtimeEdge: boolean, largestSccAfter: number, reduction: number }[] = []
  const largest = groups[0] ?? [], runnerUp = groups[1]?.length ?? 0
  // Only a cut inside a unique largest SCC can reduce the global maximum.
  if (largest.length <= Math.max(1, runnerUp)) return ranking
  const subgraph: Graph = new Map(largest.map(file => [file, source.get(file)!]))
  for (const [from, targets] of subgraph) {
    for (const to of targets) {
      if (!subgraph.has(to) || from === to) continue
      const largestSccAfter = Math.max(runnerUp, components(subgraph, from, to)[0].length)
      const reduction = largest.length - largestSccAfter
      if (reduction) ranking.push({ edge: `${from}:${to}`, runtimeEdge: runtime.get(from)?.has(to) ?? false, largestSccAfter, reduction })
    }
  }
  return ranking.sort((a, b) => b.reduction - a.reduction || a.edge.localeCompare(b.edge)).slice(0, 10)
}

export function architectureMetrics(graphs: { source: Graph, runtime: Graph }, options: { without?: string, hotspots?: boolean } = {}) {
  let { source, runtime } = graphs
  if (options.without !== undefined) {
    const [from, to, extra] = options.without.split(':')
    const includes = (graph: Graph) => graph.has(to) && graph.get(from)?.has(to)
    if (extra !== undefined || !from || !to || !(includes(source) || includes(runtime))) {
      throw new Error(`Expected an internal edge for --without src/from.ts:src/to.ts, got ${options.without}`)
    }
    function remove(graph: Graph) {
      if (!includes(graph)) return graph
      const targets = new Set(graph.get(from))
      targets.delete(to)
      return new Map(graph).set(from, targets)
    }
    source = remove(source)
    runtime = remove(runtime)
  }
  const groups = components(source)
  return {
    without: options.without,
    conductance: 'boundary / min(volume, 2*edges - volume); volume = in-degree + out-degree; zero denominator gives 0',
    source: measure(source, groups), runtime: measure(runtime, components(runtime)),
    sourceHotspots: options.hotspots ? hotspots(source, runtime, groups) : undefined,
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { without: { type: 'string' }, hotspots: { type: 'boolean' } } })
  console.log(JSON.stringify(architectureMetrics(loadArchitectureGraphs(), values), null, 2))
}
