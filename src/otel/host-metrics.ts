import { monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks'
import { HOST_SAMPLE_SCOPE, type OtelStore } from './store.ts'

const periodMs = 60_000
const retentionMs = 14 * 86400_000
const resolutionMs = 50

/** One sampler per Main process, never per Project. No session labels or trace payloads. */
export function startHostMetrics(store: Pick<OtelStore, 'ingestMetrics' | 'pruneHostSamples'>): () => void {
  const delay = monitorEventLoopDelay({ resolution: resolutionMs })
  let gcMs = 0, gcCount = 0
  const gc = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) { gcMs += entry.duration; gcCount++ }
  })
  let at = performance.now(), cpu = process.cpuUsage(), loop = performance.eventLoopUtilization()
  let nextPrune = 0, warned = false
  const sample = () => {
    try {
      const now = performance.now(), wall = Date.now(), elapsed = now - at
      if (elapsed <= 0) return
      const usage = process.cpuUsage(), current = performance.eventLoopUtilization()
      const { rss, heapUsed, external } = process.memoryUsage()
      const timeUnixNano = String(BigInt(wall) * 1_000_000n)
      const gauge = (name: string, unit: string, asDouble: number) => ({
        name: `shadow.host.${name}`, unit, gauge: { dataPoints: [{ timeUnixNano, asDouble }] },
      })
      const metrics = [
        gauge('window', 'ms', elapsed), gauge('uptime', 's', process.uptime()),
        gauge('rss', 'By', rss), gauge('heap_used', 'By', heapUsed), gauge('external', 'By', external),
        gauge('cpu_cores', '1', (usage.user - cpu.user + usage.system - cpu.system) / (elapsed * 1000)),
        gauge('event_loop.utilization', '1', performance.eventLoopUtilization(current, loop).utilization),
        gauge('gc.duration', 'ms', gcMs), gauge('gc.count', '1', gcCount),
      ]
      // Native histogram values include the timer period. Report only the excess.
      if (delay.count) {
        metrics.push(gauge('event_loop.delay_p99', 'ms', Math.max(0, delay.percentile(99) / 1e6 - resolutionMs)),
          gauge('event_loop.delay_max', 'ms', Math.max(0, delay.max / 1e6 - resolutionMs)))
      }
      at = now; cpu = usage; loop = current; gcMs = gcCount = 0; delay.reset()
      store.ingestMetrics({ resourceMetrics: [{ scopeMetrics: [{ scope: HOST_SAMPLE_SCOPE, metrics }] }] })
      if (wall >= nextPrune) {
        nextPrune = wall + 3600_000
        store.pruneHostSamples(wall - retentionMs)
      }
      warned = false
    } catch {
      if (!warned) console.warn('[telemetry] Host performance sampling failed; will retry.')
      warned = true
    }
  }
  let timer: NodeJS.Timeout | undefined
  const stop = () => { clearInterval(timer); gc.disconnect(); delay.disable() }
  try {
    delay.enable()
    gc.observe({ entryTypes: ['gc'] })
    timer = setInterval(sample, periodMs).unref()
  } catch {
    stop()
    console.warn('[telemetry] Host performance sampling unavailable.')
  }
  return stop
}
