import { shallowReactive, type ObjectDirective } from 'vue'
import { sessionKey, type SessionRef } from './api-url.ts'
import { personal, teamMode, teamReady, userStorage } from './team.ts'
import { createReplySync } from './reply-read-sync.ts'
import type { SidebarSession } from './folders-sidebar.ts'

const prefix = 'shadow.reply-reads.v1:'
type Conversation = Pick<SidebarSession, 'projectId' | 'sessionId' | 'finalReplyTimes' | 'readThrough' | 'automation'>

export function createReplyReads(storage: () => Pick<Storage, 'getItem' | 'setItem'>) {
  const cache = shallowReactive(new Map<string, Set<string>>())
  function load(key: string) {
    try {
      const values: unknown = JSON.parse(storage().getItem(key) ?? '[]')
      if (Array.isArray(values)) return new Set<string>(values.slice(-100).filter(v => typeof v === 'string'))
    } catch { /* Storage can be unavailable in private windows. */ }
    return new Set<string>()
  }
  let sync: ReturnType<typeof createReplySync> | undefined
  const targets = new Map<string, SessionRef>()
  function connect(base: string, request = fetch) {
    const client = createReplySync(base, request)
    sync = client
    globalThis.window?.addEventListener('online', client.flush)
    return () => {
      globalThis.window?.removeEventListener('online', client.flush)
      client.dispose()
      if (sync === client) sync = undefined
    }
  }
  function unread(session?: Conversation) {
    const result = new Map<string, string>()
    if (!session?.projectId || !session.finalReplyTimes?.length) return result
    const ref = { projectId: session.projectId, sessionId: session.sessionId }
    let readThrough = session.readThrough
    if (teamMode) {
      if (!teamReady(ref.projectId)) return result
      const readAt = personal(ref.projectId, ref.sessionId).readAt
      readThrough = readAt === undefined ? undefined : new Date(readAt).toISOString()
    }
    const id = sessionKey(ref)
    const key = prefix + id
    if (!cache.has(key)) cache.set(key, load(key))
    const seen = cache.get(key)!
    if (session.automation?.contextMode === 'fresh') {
      for (const time of session.finalReplyTimes) if (!seen.has(time)) result.set(time, key)
      return result
    }
    targets.set(key, ref)
    // Only migrate exact matches from the host's bounded index, never an
    // arbitrary local timestamp (or the client's wall clock).
    if (readThrough) sync?.confirm(id, readThrough)
    let through = sync?.through(id) ?? (readThrough ? Date.parse(readThrough) : -Infinity)
    let local: string | undefined
    for (const time of session.finalReplyTimes) {
      if (seen.has(time) && Date.parse(time) > through) {
        through = Date.parse(time)
        local = time
      }
    }
    if (local) sync?.enqueue(ref, local)
    for (const time of session.finalReplyTimes) if (Date.parse(time) > through) result.set(time, key)
    return result
  }
  /** A failed run may have no final assistant message. Its saved result card
   * still has a host-issued timestamp and a distinct per-run receipt key. */
  function unreadAutomationResult(session?: SidebarSession) {
    const ref = session?.automation
    const time = ref?.attentionAt
    if (!session?.projectId || !time || ref.config?.source !== 'cron' || ref.contextMode !== 'fresh'
      || session.parentSessionId || session.mode !== 'task' || session.channelAddress
      || (session.executionStatus !== 'completed' && session.executionStatus !== 'failed'
        && !(session.executionStatus === 'cancelled' && ref.attentionFailure === 'timeout'))) return
    const key = unread({ projectId: session.projectId, sessionId: session.sessionId, automation: ref, finalReplyTimes: [time] }).get(time)
    if (key) return { key, time }
  }
  function mark(key: string, time: string) {
    const seen = new Set([...load(key), ...(cache.get(key) ?? []), time])
    // Evict by reply time, not read order: scrolling backwards must not
    // resurrect a newer receipt when the server's 100-card window advances.
    const bounded = new Set([...seen].sort().slice(-100))
    cache.set(key, bounded)
    const ref = targets.get(key)
    if (ref) sync?.enqueue(ref, time)
    try { storage().setItem(key, JSON.stringify([...bounded])) } catch { /* Keep in-memory receipts. */ }
  }
  function invalidate(key: string | null) {
    if (key === null) cache.clear()
    else if (key.startsWith(prefix)) cache.delete(key)
  }
  return { unread, unreadAutomationResult, mark, invalidate, connect }
}

const receipts = createReplyReads(userStorage)
export const connectReplyReads = receipts.connect
export const markReplyRead = receipts.mark
export const unreadReplies = receipts.unread
export const unreadAutomationResult = receipts.unreadAutomationResult
if (typeof window !== 'undefined') window.addEventListener('storage', event => receipts.invalidate(teamMode ? null : event.key))

// Observe the answer bubble, not the reasoning disclosure above it. Rebind when
// history recycles a row or the summary arrives after the card was mounted.
type Target = { key: string; time: string } | undefined
const observers = new WeakMap<HTMLElement, { card: Element; cleanup: () => void }>()
function stop(row: HTMLElement) {
  observers.get(row)?.cleanup()
  observers.delete(row)
}
function observe(row: HTMLElement, target: Target) {
  stop(row)
  if (!target || typeof IntersectionObserver === 'undefined') return
  const card = row.matches('.automation-result-message') ? row
    : row.querySelector(':scope > .chat-assistant, :scope > .automation-result-message')
  if (!card) return
  const observer = new IntersectionObserver(entries => {
    if (observers.get(row)?.cleanup !== cleanup || document.hidden || !card.isConnected) return
    if (entries.some(entry => entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0)) {
      stop(row)
      receipts.mark(target.key, target.time)
    }
  }, { threshold: 0.0000001 }) // Edge contact alone has zero visible area.
  function refresh() {
    observer.disconnect()
    if (!document.hidden) observer.observe(card!)
  }
  function cleanup() {
    observer.disconnect()
    document.removeEventListener('visibilitychange', refresh)
  }
  observers.set(row, { card, cleanup })
  document.addEventListener('visibilitychange', refresh)
  refresh()
}
export const vReplyRead: ObjectDirective<HTMLElement, Target> = {
  mounted: (row, binding) => observe(row, binding.value),
  updated(row, { value, oldValue }) {
    if (value?.key !== oldValue?.key || value?.time !== oldValue?.time || (value && !observers.get(row)?.card.isConnected)) observe(row, value)
  },
  beforeUnmount: stop,
}
