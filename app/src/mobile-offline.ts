import { ref, shallowRef, watch, type InjectionKey } from 'vue'
import type { MobileCredentials, MobileSession } from './mobile-client.ts'

export interface OfflineBridge {
  read(options: { scope: string }): Promise<{ value: string | null }>
  unlock(options: { scope: string }): Promise<{ value: string | null }>
  write(options: { scope: string; value: string }): Promise<void>
  remove?(options: { scope: string }): Promise<void>
  clear(): Promise<void>
}
export type OfflineLine = { role: 'user' | 'assistant'; text: string }
type Row = { id: string; title: string }
type SavedChat = Row & { project: string; lines: OfflineLine[]; savedAt: number }
type Draft = { project: string; key: string; text: string }
type Copy = { version: 1; verifiedAt: number; lists: { project: string; rows: Row[] }[]; chats: SavedChat[]; drafts: Draft[] }
const blank = (): Copy => ({ version: 1, verifiedAt: 0, lists: [], chats: [], drafts: [] })
const preference = 'shadow.mobile.saveRecent'
const encoder = new TextEncoder()
const bounded = (s: unknown, max: number): s is string => typeof s === 'string' && s.length <= max
const idOk = (s: unknown): s is string => bounded(s, 1024) && s.length > 0
const rowOk = (r: Row) => r && idOk(r.id) && bounded(r.title, 240)
const nowValid = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= Date.now()
const MAX = 2 * 1024 * 1024
function decode(value: string | null): Copy {
  if (value === null) return blank()
  if (!bounded(value, MAX) || encoder.encode(value).length > MAX) throw new Error('Invalid size')
  const c: Copy = JSON.parse(value)
  if (c?.version !== 1 || !nowValid(c.verifiedAt) || !Array.isArray(c.lists) || c.lists.length > 6 ||
    !c.lists.every(l => idOk(l.project) && Array.isArray(l.rows) && l.rows.length <= 30 && l.rows.every(rowOk)) ||
    !Array.isArray(c.chats) || c.chats.length > 12 || !c.chats.every(r => rowOk(r) && idOk(r.project) && nowValid(r.savedAt) &&
      Array.isArray(r.lines) && r.lines.length <= 40 && r.lines.every(l => (l.role === 'user' || l.role === 'assistant') && bounded(l.text, 8192))) ||
    !Array.isArray(c.drafts) || c.drafts.length > 24 || !c.drafts.every(d => idOk(d.project) && idOk(d.key) && bounded(d.text, 65536))) {
    throw new Error('Invalid copy')
  }
  return c
}

// The authenticated encryption domain follows the grant, not the loopback port.
async function grantScope(c: MobileCredentials) {
  const bytes = encoder.encode(JSON.stringify(['shadow-offline-v1', c.target!.endpointId, c.peerId, c.accessToken]))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
}
function preferenceEnabled() {
  try { return localStorage.getItem(preference) !== 'off' } catch { return true }
}

export function createMobileOffline(session: MobileSession, bridge: OfflineBridge) {
  const enabled = ref(preferenceEnabled()), ready = ref(false), failed = ref(false)
  const unlocking = ref(false), unlockFailed = ref(false)
  const reading = shallowRef<Copy>()
  let copy = blank(), owner: MobileCredentials | undefined, scope = ''
  let epoch = 0, dirty = false, disposed = false
  let writeTimer: ReturnType<typeof setTimeout> | undefined
  let lockTimer: ReturnType<typeof setTimeout> | undefined
  let queue = Promise.resolve()
  function lock() {
    clearTimeout(lockTimer)
    reading.value = undefined
  }
  function reset() {
    ++epoch
    ready.value = false
    clearTimeout(writeTimer)
    writeTimer = undefined
    dirty = false
    owner = undefined
    scope = ''
    copy = blank()
    lock()
  }
  function flush() {
    clearTimeout(writeTimer)
    writeTimer = undefined
    if (!dirty || !scope || !enabled.value) return queue
    dirty = false
    const ticket = epoch
    // A switch may reset the viewer before this queued write runs. Finish
    // the departing grant's draft under its own scope, never its successor's.
    const snapshot = copy, key = scope
    queue = queue.then(async () => {
      if (!enabled.value) return
      let value = JSON.stringify(snapshot)
      while (encoder.encode(value).length > MAX) {
        if (snapshot.chats.length) snapshot.chats.pop()
        else if (snapshot.lists.length) snapshot.lists.pop()
        else if (snapshot.drafts.length > 1) snapshot.drafts.pop()
        else throw new Error('Copy too large')
        value = JSON.stringify(snapshot)
      }
      await bridge.write({ scope: key, value })
      if (epoch === ticket) failed.value = false
    }).catch(() => { if (epoch === ticket) { failed.value = true; dirty = true } })
    return queue
  }
  function changed() {
    dirty = true
    writeTimer ??= setTimeout(flush, 350)
  }
  async function attach(current: MobileCredentials) {
    const ticket = ++epoch
    const valid = () => !disposed && ticket === epoch && enabled.value && session.view.value === 'connected' && session.credentials() === current
    try {
      const key = await grantScope(current)
      await queue
      if (!valid()) return
      const saved = await bridge.read({ scope: key })
      if (!valid()) return
      copy = decode(saved.value)
      scope = key
      owner = current
      // An online grant alone does not reauthorize every previously cached
      // Project. Extend an existing offline window only after catalog pruning.
      if (!copy.verifiedAt) copy.verifiedAt = Date.now()
      failed.value = false
      ready.value = true
      changed()
    } catch { if (valid()) failed.value = true }
  }
  function sync() {
    if (disposed) return
    const current = session.credentials()
    if (session.view.value !== 'connected') {
      if (ready.value) void flush()
      ready.value = false
      if (session.view.value === 'paused' || !session.offlineAllowed.value) lock()
      if (session.view.value === 'pairing' || !current) reset()
      return
    }
    lock()
    unlockFailed.value = false
    if (!enabled.value || !current?.target || !current.peerId) return reset()
    if (current !== owner) { reset(); void attach(current); return }
    ready.value = true
  }
  const stop = watch(session.view, sync, { immediate: true, flush: 'sync' })
  const stopAllowed = watch(session.offlineAllowed, allowed => { if (!allowed) lock() }, { flush: 'sync' })
  function setEnabled(value: boolean) {
    if (disposed || session.view.value !== 'connected') return
    enabled.value = value
    try { localStorage.setItem(preference, value ? 'on' : 'off') } catch { /* Session-only preference. */ }
    if (value) sync()
    else {
      reset()
      queue = queue.then(() => bridge.clear()).then(() => { failed.value = false }, () => { failed.value = true })
    }
  }
  async function unlock() {
    const current = session.credentials()
    if (disposed || !enabled.value || !current?.target || !current.peerId || unlocking.value) return
    unlocking.value = true
    unlockFailed.value = false
    try {
      const result = await session.confirmOffline(async () => {
        const key = await grantScope(current)
        await queue
        if (disposed || current !== session.credentials() || !session.offlineAllowed.value) return
        return bridge.unlock({ scope: key })
      })
      if (!result || disposed || current !== session.credentials() || !session.offlineAllowed.value || session.view.value !== 'error') return
      const snapshot = decode(result.value)
      const remaining = snapshot.verifiedAt + 24 * 60 * 60_000 - Date.now()
      if (remaining <= 0 || !(snapshot.chats.length || snapshot.lists.some(l => l.rows.length) || snapshot.drafts.length)) {
        unlockFailed.value = true
        return
      }
      reading.value = snapshot
      lockTimer = setTimeout(lock, Math.min(remaining, 5 * 60_000))
    } catch { unlockFailed.value = true }
    finally { unlocking.value = false }
  }
  return {
    enabled, ready, failed, reading, unlocking, unlockFailed, unlock, lock, setEnabled, flush,
    async remove(grant: MobileCredentials) {
      await queue
      await bridge.remove?.({ scope: await grantScope(grant) })
    },
    reconcileProjects(ids: readonly string[]) {
      if (!ready.value || !ids.every(idOk)) return
      const allowed = new Set(ids)
      const accessible = (item: { project: string }) => allowed.has(item.project)
      copy.lists = copy.lists.filter(accessible)
      copy.chats = copy.chats.filter(accessible)
      copy.drafts = copy.drafts.filter(accessible)
      copy.verifiedAt = Date.now()
      changed()
    },
    rememberList(project: string, rows: readonly Row[]) {
      if (!ready.value || !idOk(project)) return
      const ids = new Set(rows.map(r => r.id))
      copy.chats = copy.chats.filter(c => c.project !== project || ids.has(c.id))
      copy.drafts = copy.drafts.filter(d => d.project !== project || d.key.startsWith('draft:') || ids.has(d.key))
      const recent = rows.slice(0, 30).filter(r => idOk(r.id)).map(r => ({ id: r.id, title: r.title.slice(0, 240) }))
      copy.lists = [{ project, rows: recent }, ...copy.lists.filter(l => l.project !== project)].slice(0, 6)
      changed()
    },
    rememberChat(project: string, id: string, title: string, lines: readonly OfflineLine[]) {
      if (!ready.value || !idOk(project) || !idOk(id)) return
      const recent: OfflineLine[] = []
      let left = 36_000
      for (const line of lines.slice(-40).reverse()) {
        if (left <= 0) break
        if ((line.role !== 'user' && line.role !== 'assistant') || !line.text) continue
        const limit = Math.min(left, 8192)
        const text = line.text.length > limit ? line.text.slice(0, limit - 1) + '…' : line.text
        recent.unshift({ role: line.role, text })
        left -= text.length
      }
      const row = { project, id, title: title.slice(0, 240), lines: recent, savedAt: Date.now() }
      copy.chats = [row, ...copy.chats.filter(c => c.project !== project || c.id !== id)].slice(0, 12)
      changed()
    },
    preview(project: string, id: string): readonly OfflineLine[] {
      return ready.value ? copy.chats.find(c => c.project === project && c.id === id)?.lines ?? [] : []
    },
    rememberDraft(project: string, key: string, text: string) {
      if (!ready.value || !idOk(project) || !idOk(key)) return
      copy.drafts = copy.drafts.filter(d => d.project !== project || d.key !== key)
      if (text && text.length <= 65536) copy.drafts.unshift({ project, key, text })
      copy.drafts.length = Math.min(copy.drafts.length, 24)
      changed()
    },
    draft(project: string, key: string) {
      return ready.value ? copy.drafts.find(d => d.project === project && d.key === key)?.text ?? '' : ''
    },
    forgetChat(project: string, id: string) {
      if (!ready.value) return
      for (const l of copy.lists) if (l.project === project) l.rows = l.rows.filter(r => r.id !== id)
      copy.drafts = copy.drafts.filter(d => d.project !== project || d.key !== id)
      copy.chats = copy.chats.filter(c => c.project !== project || c.id !== id)
      dirty = true; void flush()
    },
    forgetProject(project: string) {
      if (!ready.value) return
      copy.lists = copy.lists.filter(l => l.project !== project)
      copy.drafts = copy.drafts.filter(d => d.project !== project)
      copy.chats = copy.chats.filter(c => c.project !== project)
      dirty = true; void flush()
    },
    dispose() { disposed = true; stop(); stopAllowed(); lock(); void flush(); ready.value = false },
  }
}
export type MobileOffline = ReturnType<typeof createMobileOffline>
export const mobileOfflineKey: InjectionKey<MobileOffline> = Symbol('mobile-offline')
