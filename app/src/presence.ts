import type { PresenceReport } from '../../src/sessions/presence-contract.ts'
import { apiUrl } from './api-url.ts'
import type { DesktopPresenceApi } from '../../desktop/src/presence-contract.ts'

/** A heartbeat is transport only, never evidence of actual input. */
export function startPresence(base: string | (() => string), window: Window, document: Document,
  native?: DesktopPresenceApi, request: typeof fetch = fetch, sendSocket?: (report: PresenceReport) => boolean): () => void {
  const clientId = crypto.randomUUID()
  let lastInteraction: { monotonic: number; wall: number } | null = null
  let stopped = false
  let sending = false
  const lifetime = new AbortController()
  const interact = (event: Event) => {
    if (event.isTrusted && document.visibilityState === 'visible' && document.hasFocus()) {
      lastInteraction = { monotonic: performance.now(), wall: Date.now() }
    }
  }
  const send = async () => {
    if (stopped || sending) return
    sending = true
    try {
      const started = Date.now()
      const system = await native?.system().catch(() => null) ?? null
      // A hidden/suspended renderer may resume with a queued IPC reply. Drop it
      // rather than refreshing expired evidence. performance.now can pause in sleep.
      const now = Date.now()
      if (stopped || now < started || now - started >= 15_000) return
      const interactionAgeMs = lastInteraction === null ? null : Math.min(86_400_000,
        Math.floor(Math.max(0, now - lastInteraction.wall, performance.now() - lastInteraction.monotonic)))
      const report = { clientId, visible: document.visibilityState === 'visible', focused: document.hasFocus(),
        interactionAgeMs, system }
      if (sendSocket?.(report)) return
      const response = await request(apiUrl(typeof base === 'function' ? base() : base, '/api/chat/presence'), {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report),
      })
      // fetch resolves at headers. Drain even error/legacy JSON responses so the
      // request finishes before its timeout signal fires; presence has no payload.
      await response.arrayBuffer()
    } catch { /* Missing/expired authentication and offline clients naturally become unknown. */ }
    finally { sending = false }
  }
  const changed = () => { void send() }
  for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(event, interact, { passive: true })
  document.addEventListener('visibilitychange', changed)
  window.addEventListener('focus', changed)
  window.addEventListener('blur', changed)
  const timer = setInterval(changed, 15_000)
  changed()
  return () => {
    stopped = true
    lifetime.abort()
    clearInterval(timer)
    for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.removeEventListener(event, interact)
    document.removeEventListener('visibilitychange', changed)
    window.removeEventListener('focus', changed)
    window.removeEventListener('blur', changed)
  }
}
