import { hostBase } from './api-url.ts'

// Only this module's transparent diagnostic wrappers are aliases. Custom or
// authenticated injected transports remain distinct, even for identical URLs.
const instrumentedFetch = new WeakMap<typeof fetch, typeof fetch>()
export function fetchTransportIdentity(request: typeof fetch): typeof fetch {
  while (instrumentedFetch.has(request)) request = instrumentedFetch.get(request)!
  return request
}

/** Retain the transport authority, but dispatch through its current logger. */
export function diagnosticFetch(request: typeof fetch): typeof fetch {
  const identity = fetchTransportIdentity(request)
  return (input, init) => {
    const current = globalThis.fetch
    return Reflect.apply(fetchTransportIdentity(current) === identity ? current : identity, globalThis, [input, init])
  }
}

/** Development metadata only: no headers, query, bodies or arbitrary paths.
 * Chromium's native error codes are not exposed by fetch. */
export function installFrontendNetworkLog(
  target: Window & typeof globalThis,
  base: string,
  capture: (message: string) => void,
): () => void {
  const scope = new URL(base)
  const prefix = scope.pathname.replace(/\/$/, '')
  const hostPrefix = new URL(hostBase(base)).pathname.replace(/\/$/, '')
  const label = (input: unknown): string | undefined => {
    try {
      const raw = typeof input === 'string' || input instanceof URL ? input : input instanceof Request ? input.url : undefined
      if (!raw) return
      const url = new URL(String(raw), target.location.href)
      if (url.origin !== scope.origin) return
      let path = url.pathname
      if (path.startsWith(`${prefix}/api/`)) path = path.slice(prefix.length)
      else if (path.startsWith(`${hostPrefix}/api/`)) path = path.slice(hostPrefix.length)
      else return
      // Only fixed endpoint identities; excludes diagnostic transport itself.
      const endpoint = /^\/api\/(live|projects|service-groups|agent-types|work\/history|background-tasks)(?:\/|$)/.exec(path)?.[1]
      return endpoint ? `API ${endpoint}` : undefined
    } catch { return }
  }
  let active = true
  const report = (message: string) => { if (active) { try { capture(message) } catch { /* diagnostic only */ } } }
  const originalFetch = target.fetch
  const wrappedFetch: typeof fetch = function(this: unknown, input, init) {
    const endpoint = label(input)
    return Reflect.apply(originalFetch, this, [input, init]).then((response: Response) => {
      if (endpoint && response.status >= 400) report(`${endpoint}: HTTP ${response.status}`)
      return response
    }, (error: unknown) => {
      if (endpoint && !(init?.signal?.aborted || (input instanceof Request && input.signal.aborted))) report(`${endpoint}: fetch failed (network/CORS/connection; browser code unavailable)`)
      throw error
    })
  }
  instrumentedFetch.set(wrappedFetch, originalFetch)
  target.fetch = wrappedFetch
  return () => {
    active = false
    if (target.fetch === wrappedFetch) target.fetch = originalFetch
  }
}

/** Production side channel. Capture the current owner's sink at dispatch so a
 * response finishing after a project switch can't enter the new owner's log. */
export function observeHttp(target: typeof globalThis, select: (url: URL) =>
  ((ms: number, response?: Response, aborted?: boolean) => void) | undefined) {
  const original = target.fetch
  let active = true
  const wrapped: typeof fetch = function(this: unknown, input, init) {
    let sink: ReturnType<typeof select>
    try {
      if (active) sink = select(new URL(input instanceof Request ? input.url : input, target.location.href))
    } catch { /* unknown request */ }
    const started = performance.now()
    const result = Reflect.apply(original, this, [input, init]) as Promise<Response>
    if (sink) void result.then(
      response => { if (active) sink?.(Math.round(performance.now() - started), response) },
      () => { if (active) sink?.(Math.round(performance.now() - started), undefined,
        init?.signal?.aborted || (input instanceof Request && input.signal.aborted)) },
    ).catch(() => {})
    return result
  }
  instrumentedFetch.set(wrapped, original)
  target.fetch = wrapped
  return () => {
    active = false
    if (target.fetch === wrapped) target.fetch = original
  }
}
