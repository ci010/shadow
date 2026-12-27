import { shallowReactive } from 'vue'
import { apiUrl, projectBase, sessionKey, type SessionRef } from './api-url.ts'

interface Receipt {
  ref: SessionRef; time: string; due: number; backoff: number
  retriedAuth?: boolean; flushAfterSend?: boolean
}

/** Coalesce scrolls and limit concurrency when importing old profiles. A
 * transient failure in one chat must not delay other chats' receipts. */
export function createReplySync(base: string, request = fetch) {
  // A stale client may learn of further progress from the POST response
  // without a new broadcast (Main was already ahead).
  const confirmed = shallowReactive(new Map<string, number>())
  // A reactive summary may offer the same local receipt on every render.
  // Do not retry permanent failures until a newer receipt or a new connection.
  const rejected = new Map<string, number>()
  const pending = new Map<string, Receipt>()
  const active = new Set<string>()
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let wakeAt = Infinity

  function schedule(at: number) {
    if (at >= wakeAt || controller.signal.aborted) return
    clearTimeout(timer)
    wakeAt = at
    timer = setTimeout(drain, Math.max(0, at - Date.now()))
  }
  function confirm(key: string, time: string) {
    const value = Date.parse(time)
    if (value > (confirmed.get(key) ?? -Infinity)) confirmed.set(key, value)
    const next = pending.get(key)
    if (next && Date.parse(next.time) <= value) pending.delete(key)
  }
  function enqueue(ref: SessionRef, time: string) {
    const key = sessionKey(ref)
    const previous = pending.get(key)
    if (Date.parse(time) <= (previous ? Date.parse(previous.time) : Math.max(confirmed.get(key) ?? -Infinity, rejected.get(key) ?? -Infinity))) return
    const due = Math.min(previous?.due ?? Infinity, Date.now() + 120)
    pending.set(key, { ref, time, due, backoff: 1000 })
    schedule(due)
  }
  async function send(key: string, entry: Receipt) {
    active.add(key)
    entry.flushAfterSend = false
    const { ref, time } = entry
    try {
      const url = apiUrl(projectBase(base, ref.projectId), `/api/sessions/${encodeURIComponent(ref.sessionId)}/read-through`)
      const response = await request(url, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ readThrough: time }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) })
      if (response.ok) {
        const result = await response.json()
        if (typeof result?.readThrough === 'string' && Date.parse(result.readThrough) >= Date.parse(time)) {
          confirm(key, result.readThrough)
          return
        }
      } else if (response.status < 500 && response.status !== 429 && response.status !== 408) {
        // Child can refresh its grant after a 401. Give it one retry, not an
        // unbounded authorization loop. A temporarily unavailable workspace
        // can also recover without a new reply or another visit to this chat.
        if (response.status === 401 && !entry.retriedAuth) { entry.retriedAuth = true; return }
        if (response.status === 409 && (await response.json().catch(() => null))?.error === 'folder_unavailable') return
        if (pending.get(key) === entry) {
          pending.delete(key)
          rejected.set(key, Date.parse(time))
        }
        return
      }
    } catch { /* Offline: keep the local receipt and retry with backoff. */ }
    finally {
      active.delete(key)
      if (pending.get(key) === entry) {
        entry.due = entry.flushAfterSend ? 0 : Date.now() + entry.backoff
        entry.backoff = Math.min(30000, entry.backoff * 2)
      }
      if (pending.size) schedule(Date.now())
    }
  }
  function drain() {
    wakeAt = Infinity
    for (const [key, entry] of pending) {
      if (active.size >= 4) break
      if (active.has(key)) continue
      if (entry.due > Date.now()) schedule(entry.due)
      else void send(key, entry)
    }
  }
  function flush() {
    // pagehide can freeze timers immediately. Start the bounded batch now,
    // rather than scheduling another turn of the event loop.
    if (!pending.size || controller.signal.aborted) return
    clearTimeout(timer)
    for (const [key, entry] of pending) {
      entry.due = 0
      if (active.has(key)) entry.flushAfterSend = true
    }
    drain()
  }
  function dispose() {
    clearTimeout(timer)
    pending.clear()
    controller.abort()
  }
  return { enqueue, confirm, through: (key: string) => confirmed.get(key), flush, dispose }
}
