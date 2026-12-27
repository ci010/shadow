import { parseClientReport, type ClientEvent, type ClientReport } from '../../src/runtime/client-diagnostics-wire.ts'
import { diagnosticId, DIAGNOSTIC_ID_HEADER } from '../../src/runtime/api-request-diagnostic.ts'
import { apiUrl, projectBase } from './api-url.ts'
import type { InstallationContextV1 } from './installation-context.ts'
import type { MobileCredentials } from './mobile-client.ts'
import type { LiveSample } from './stores/live.ts'
import { createUuid } from './uuid.ts'
import manifest from '../package.json' with { type: 'json' }
const version = manifest.version

export const endpoint = '/api/runtime/client-diagnostics'
const windowMs = 5 * 60_000
const retention = 24 * 3600_000
const key = 'shadow.client-diagnostics.v1'

/** Local partition only, never part of a report. A logical mobile endpoint
 * survives changes in loopback port; re-pairing must change the partition.
 * A Child node ID alone cannot prove its current pairing, nor can a URL. */
export async function diagnosticScope(context: InstallationContextV1, project: string, mobile?: MobileCredentials) {
  if (!project || !crypto.subtle) return
  const { mode, localNodeId, apiBase } = context
  if (mode === 'client') {
    if (!mobile?.accessToken || (mobile.appOrigin ?? mobile.origin) !== apiBase ||
      (mobile.target && (!mobile.peerId || !mobile.target.endpointId))) return
  } else if (mode !== 'main' || !localNodeId || localNodeId === 'local' || mobile) return
  const bytes = new TextEncoder().encode(JSON.stringify(['shadow-diagnostics:1', mode, localNodeId,
    apiBase, project, mobile?.target?.endpointId, mobile?.peerId, mobile?.accessToken]))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
}

// Keep unsent incident snapshots separate from explicit user submissions.
// One pending report per scope; never discard another project's send to fit.
type Entry = { scope: string; report: ClientReport }
type Journal = { pending: Entry[]; recent: Entry[] }
function journal(): Journal {
  const raw = localStorage.getItem(key)
  const value = raw && raw.length < 1_000_000 ? JSON.parse(raw) : {}
  function entries(list: unknown, age: number) {
    const result: Entry[] = []
    if (Array.isArray(list)) for (const item of list.slice(-6)) {
      if (typeof item?.scope !== 'string' || !/^[a-f0-9]{64}$/.test(item.scope)) continue
      const report = parseClientReport(item.report)
      if (report && report.createdAt <= Date.now() && report.createdAt >= Date.now() - age) {
        result.push({ scope: item.scope, report })
      }
    }
    return result
  }
  const data = { pending: entries(value?.pending, retention), recent: entries(value?.recent, windowMs) }
  if (raw && (data.pending.length !== value?.pending?.length || data.recent.length !== value?.recent?.length)) {
    localStorage.setItem(key, JSON.stringify(data))
  }
  return data
}
export function clearClientDiagnostics() {
  try { localStorage.removeItem(key) } catch { /* unavailable storage */ }
}
export function savedReports(scope: string) {
  const data = journal()
  return { pending: data.pending.find(item => item.scope === scope)?.report,
    recent: data.recent.find(item => item.scope === scope)?.report }
}
export function saveReport(scope: string, type: keyof Journal, report: ClientReport) {
  const data = journal()
  if (type === 'pending' && (data.pending.length >= 6 || data.pending.some(item => item.scope === scope))) return false
  data[type] = [...data[type].filter(item => item.scope !== scope).slice(-5), { scope, report }]
  localStorage.setItem(key, JSON.stringify(data))
  return true
}
export function removePending(scope: string, id: string) {
  const data = journal()
  data.pending = data.pending.filter(item => item.scope !== scope || item.report.id !== id)
  localStorage.setItem(key, JSON.stringify(data))
}

const incident = (event: ClientEvent) => event.kind === 'error' || event.code === 'offline' ||
  event.code === 'close' || event.code === 'timeout' || event.code === 'failure' || event.code === 'network' ||
  event.code === 'reconnecting' || (event.kind === 'http' && (event.n ?? 0) >= 400)

export function createRecorder(platform: ClientReport['platform'], userAgent: string, onIncident?: () => void) {
  const major = /(?:Chrome|Version|AppleWebKit)\/(\d{1,4})\b/g
  const versions = [...userAgent.matchAll(major)]
  const webview = Number((versions.find(match => !match[0].startsWith('Apple')) ?? versions[0])?.[1]) || undefined
  let events: ClientEvent[] = []
  let generation = 0
  let epoch: string | undefined
  let clientId = createUuid()
  function trim() {
    const cutoff = Date.now() - windowMs
    events = events.filter(event => event.at >= cutoff)
    if (events.length > 120) {
      // Append trims one at a time; restore can merge two full buffers. Prefer
      // incidents in the older prefix, then fill its free slots by recency.
      const older = events.slice(0, -96)
      const keep = new Set(older.filter(incident).slice(-24))
      for (let i = older.length - 1; i >= 0 && keep.size < 24; i--) keep.add(older[i])
      events = [...older.filter(event => keep.has(event)), ...events.slice(-96)]
    }
  }
  function record(kind: ClientEvent['kind'], code: ClientEvent['code'], fields?: Omit<ClientEvent, 'kind' | 'code' | 'at'>) {
    const event = { at: Date.now(), kind, code, ...fields }
    events.push(event)
    trim()
    if (incident(event)) onIncident?.()
  }
  record('lifecycle', 'start')
  return {
    record,
    restore(recent?: ClientReport, pending?: ClientReport) {
      clientId = recent?.clientId ?? pending?.clientId ?? clientId
      if (!recent) return
      const offset = Math.max(0, ...recent.events.map(event => event.generation ?? 0))
      generation += offset
      for (const event of events) if (event.generation) event.generation += offset
      events = [...recent.events, ...events]
      trim()
    },
    live(sample: LiveSample) {
      if ('failure' in sample) {
        const { code, closeCode: n, retryAttempt: attempt, retryDelayMs: ms } = sample.failure
        record('ws', code === 'closed' ? 'close' : code === 'timeout' ? 'timeout' : code === 'invalid-frame' ? 'invalid' : 'failure', { n, attempt, ms })
      } else if (sample.cursor) {
        const [next, seq] = sample.cursor.split(':')
        if (next !== epoch) { generation++; epoch = next }
        record('cursor', 'advance', { generation, seq: Number(seq) })
      } else record('cursor', 'reset')
    },
    http(ms: number, response?: Response, aborted?: boolean) {
      const requestId = response && diagnosticId(response.headers.get(DIAGNOSTIC_ID_HEADER))
      record('http', response ? 'response' : aborted ? 'abort' : 'network', { ms, n: response?.status, requestId })
    },
    report() {
      trim()
      if (!events.length) record('lifecycle', 'snapshot')
      const report = parseClientReport({ version: 1, build: version, webview, platform, id: createUuid(), clientId,
        createdAt: Date.now(), events })
      if (!report) throw new Error('Invalid client report')
      return report
    },
  }
}

export async function sendReport(base: string, project: string, report: ClientReport, signal: AbortSignal) {
  const response = await fetch(apiUrl(projectBase(base, project), endpoint), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report),
    signal, cache: 'no-store', redirect: 'error',
  })
  if (!response.ok) return response.status === 408 || response.status === 429 || response.status >= 500 ? 'retry' : 'failed'
  const receipt = await response.json().catch(() => undefined)
  return receipt?.id === report.id ? 'sent' : 'failed'
}
