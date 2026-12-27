import { diagnosticId } from './api-request-diagnostic.ts'

// Shared with the renderer. No arbitrary messages, URLs, headers or stack traces.
export const CLIENT_REPORT_LIMIT = 64 * 1024
const codes = [
  'start', 'stop', 'open', 'close', 'connecting', 'connected', 'disconnected', 'reconnecting',
  'retry', 'timeout', 'ready', 'offline', 'online', 'stale', 'reset', 'resume', 'pause',
  'visible', 'hidden', 'background', 'foreground', 'load', 'unload', 'send', 'receive',
  'request', 'response', 'success', 'failure', 'abort', 'error', 'exception', 'rejection',
  'gap', 'replay', 'snapshot', 'sync', 'advance', 'duplicate', 'overflow', 'heartbeat',
  'ping', 'pong', 'invalid', 'expired', 'unauthorized', 'forbidden', 'not_found',
  'rate_limited', 'network', 'server',
] as const
const kinds = ['live', 'ws', 'cursor', 'http', 'lifecycle', 'error'] as const
const platforms = ['android', 'ios', 'desktop', 'web'] as const
const counters = ['n', 'ms', 'attempt', 'seq', 'generation'] as const
export type ClientEvent = {
  at: number
  kind: typeof kinds[number]
  code: typeof codes[number]
  requestId?: string
} & Partial<Record<typeof counters[number], number>>
export type ClientReport = {
  version: 1
  id: string
  createdAt: number
  clientId: string
  platform: typeof platforms[number]
  build?: string
  webview?: number
  events: ClientEvent[]
}

const build = /^(?:[0-9a-f]{7,12}|(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/i
function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function oneOf<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === 'string' && (options as readonly string[]).includes(value)
}
function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k))
}

export function parseClientReport(value: unknown): ClientReport | undefined {
  if (!record(value, ['version', 'id', 'createdAt', 'clientId', 'platform', 'build', 'webview', 'events'])) return
  const { version, id, createdAt, clientId, platform, events } = value
  if (version !== 1 || typeof id !== 'string' || !diagnosticId(id) || !integer(createdAt)
    || typeof clientId !== 'string' || !diagnosticId(clientId) || !oneOf(platform, platforms)
    || !Array.isArray(events) || events.length < 1 || events.length > 120) return
  const report: ClientReport = { version, id, createdAt, clientId, platform, events: [] }
  if (value.build !== undefined) {
    if (typeof value.build !== 'string' || value.build.length > 32 || !build.test(value.build)) return
    report.build = value.build
  }
  if (value.webview !== undefined) {
    if (!integer(value.webview)) return
    report.webview = value.webview
  }
  for (const raw of events) {
    if (!record(raw, ['at', 'kind', 'code', 'requestId', ...counters])) return
    const { at, kind, code } = raw
    if (!integer(at) || !oneOf(kind, kinds) || !oneOf(code, codes)) return
    const event: ClientEvent = { at, kind, code }
    if (raw.requestId !== undefined) {
      if (kind !== 'http' || typeof raw.requestId !== 'string' || !diagnosticId(raw.requestId)) return
      event.requestId = raw.requestId
    }
    for (const key of counters) {
      const count = raw[key]
      if (count === undefined) continue
      if (!integer(count)) return
      event[key] = count
    }
    report.events.push(event)
  }
  // Only ASCII fields survive; the route also caps incoming bytes before decoding.
  if (JSON.stringify(report).length <= CLIENT_REPORT_LIMIT) return report
}
