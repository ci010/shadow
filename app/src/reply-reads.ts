import { shallowReactive, type ObjectDirective } from 'vue'
import { sessionKey } from './api-url.ts'
import type { SidebarSession } from './folders-sidebar.ts'

const prefix = 'shadow.reply-reads.v1:'
type Conversation = Pick<SidebarSession, 'projectId' | 'sessionId' | 'finalReplyTimes'>

export function createReplyReads(storage: () => Pick<Storage, 'getItem' | 'setItem'>) {
  const cache = shallowReactive(new Map<string, Set<string>>())
  function load(key: string) {
    try {
      const values: unknown = JSON.parse(storage().getItem(key) ?? '[]')
      if (Array.isArray(values)) return new Set<string>(values.slice(-100).filter(v => typeof v === 'string'))
    } catch { /* Storage can be unavailable in private windows. */ }
    return new Set<string>()
  }
  function unread(session?: Conversation) {
    const result = new Map<string, string>()
    if (!session?.projectId || !session.finalReplyTimes?.length) return result
    const key = prefix + sessionKey({ projectId: session.projectId, sessionId: session.sessionId })
    if (!cache.has(key)) cache.set(key, load(key))
    const seen = cache.get(key)!
    for (const time of session.finalReplyTimes) if (!seen.has(time)) result.set(time, key)
    return result
  }
  function mark(key: string, time: string) {
    const seen = new Set([...load(key), ...(cache.get(key) ?? []), time])
    // Evict by reply time, not read order: scrolling backwards must not
    // resurrect a newer receipt when the server's 100-card window advances.
    const bounded = new Set([...seen].sort().slice(-100))
    cache.set(key, bounded)
    try { storage().setItem(key, JSON.stringify([...bounded])) } catch { /* Keep in-memory receipts. */ }
  }
  function invalidate(key: string | null) {
    if (key === null) cache.clear()
    else if (key.startsWith(prefix)) cache.delete(key)
  }
  return { unread, mark, invalidate }
}

const receipts = createReplyReads(() => localStorage)
export const unreadReplies = receipts.unread
if (typeof window !== 'undefined') window.addEventListener('storage', event => receipts.invalidate(event.key))

// Observe the answer bubble, not the reasoning disclosure above it. Rebind when
// history recycles a row or the summary arrives after the card was mounted.
type Target = { key: string; time: string } | undefined
const observers = new WeakMap<HTMLElement, () => void>()
function stop(row: HTMLElement) {
  observers.get(row)?.()
  observers.delete(row)
}
function observe(row: HTMLElement, target: Target) {
  stop(row)
  if (!target || typeof IntersectionObserver === 'undefined') return
  const card = row.querySelector(':scope > .chat-assistant, :scope > .automation-result-message')
  if (!card) return
  const observer = new IntersectionObserver(entries => {
    if (observers.get(row) !== cleanup || document.hidden || !card.isConnected) return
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
  observers.set(row, cleanup)
  document.addEventListener('visibilitychange', refresh)
  refresh()
}
export const vReplyRead: ObjectDirective<HTMLElement, Target> = {
  mounted: (row, binding) => observe(row, binding.value),
  updated(row, { value, oldValue }) {
    if (value?.key !== oldValue?.key || value?.time !== oldValue?.time || (value && !observers.has(row))) observe(row, value)
  },
  beforeUnmount: stop,
}
