import type { InjectionKey, Ref } from 'vue'
import type { AttentionSnapshot } from '../../src/projects/attention.ts'
import type { SidebarSession } from './folders-sidebar.ts'
import { unreadAutomationResult, unreadReplies } from './reply-reads.ts'

// One owner for direct pins, including local aliases, hidden state and feedback.
export const ChatPinsKey: InjectionKey<Readonly<Ref<{
  pinned(projectId: string, sessionId: string): boolean | undefined
  togglePin(projectId: string, sessionId: string): void
} | null>>> = Symbol('ChatPins')

function unreadRun(row: SidebarSession, projectId: string) {
  if (!row.automation || row.projectId !== projectId) return
  return unreadAutomationResult(row)
}

export function projectUnreadCount(rows: SidebarSession[], projectId: string) {
  return rows.reduce((total, row) => total + (isAttentionChat(row, projectId)
    ? unreadReplies(attentionChatRow(row)).size : unreadRun(row, projectId) ? 1 : 0), 0)
}

type AutomationShortcut = {
  key: string; projectId: string; jobId: string; title: string
  sessionId: string; latestUnreadAt: string; count: number
}

/** Keep only the newest unread destination per job, independent of summary order. */
export function automationShortcuts(rows: SidebarSession[], projectId: string) {
  const jobs = new Map<string, AutomationShortcut>()
  for (const row of rows) {
    const unread = unreadRun(row, projectId)
    if (!unread || !row.automation) continue
    const { jobId, name } = row.automation
    const previous = jobs.get(jobId)
    if (previous) {
      previous.count++
      const delta = Date.parse(unread.time) - Date.parse(previous.latestUnreadAt)
      if (delta < 0 || (!delta && previous.sessionId <= row.sessionId)) continue
    }
    jobs.set(jobId, { key: JSON.stringify([projectId, 'automation', jobId]), projectId, jobId,
      title: name, sessionId: row.sessionId, latestUnreadAt: unread.time, count: previous?.count ?? 1 })
  }
  return [...jobs.values()]
}

export function isAttentionChat(row: SidebarSession, projectId: string) {
  if (!row.isDirectChat || row.automation || row.parentSessionId || row.channelAddress || row.channelSource
    || row.attentionEligible === false || (row.mode ?? 'session') !== 'session') return false
  if (row.createdBySessionId === undefined) return !row.projectId || row.projectId === projectId
  const at = row.lastUserMessageAt
  return row.attentionEligible === true && !!row.createdBySessionId && row.projectId === projectId
    && row.sessionId.startsWith('web:chat-') && !row.contextParentSessionId
    && typeof at === 'string' && at.length === 24 && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at
}

/** The shared final-reply index also contains agent-only turns and callbacks.
 * Without turn provenance even a post-admission reply may be unrelated. Keep
 * human recency, but don't promote those cards or change ordinary read state. */
export function attentionChatRow(row: SidebarSession): SidebarSession {
  return row.createdBySessionId ? { ...row, finalReplyTimes: undefined } : row
}

export type AttentionDirection = {
  key: string
  projectId: string
  id: string
  title: string
  purpose: string
  sessionIds: string[]
  pinned: boolean
  hidden: boolean
}

const DAY = 86_400_000
const AUTO_LIMIT = 4
const FADE_DAYS = 21

type Evidence = { sessionId: string; day: number; days: number }
type Candidate = { direction: AttentionDirection; evidence: Evidence[] }

// Compare calendar days, not clock times. Several sessions on the same day
// support breadth, but their day counts cannot safely be added together.
function score(evidence: Evidence[], today: number) {
  let latest = -Infinity
  let days = 0
  for (const member of evidence) {
    latest = Math.max(latest, member.day)
    days = Math.max(days, member.days)
  }
  if (days < 2 && evidence.length < 2) return 0
  const strength = 2 * Math.min(days, 5) + Math.min(evidence.length, 5)
  return strength * (FADE_DAYS - (today - latest))
}

/** Historical baseline for scripts/attention-replay.ts, not sidebar navigation. */
export function rankAttention(
  projects: { projectId: string; directions: AttentionSnapshot['directions']; eligible: ReadonlySet<string> }[],
  preferences: ReadonlyMap<string, { pinned?: boolean; hidden?: boolean; title?: string }>,
  now: number,
): AttentionDirection[] {
  const today = Math.floor(now / DAY)
  const candidates: Candidate[] = []
  for (const { projectId, directions, eligible } of projects) {
    for (const { id, title, purpose, members } of directions) {
      const key = JSON.stringify([projectId, id])
      const pref = preferences.get(key)
      const pinned = !!pref?.pinned
      const hidden = !!pref?.hidden
      const unique = new Map<string, Evidence>()
      for (const { sessionId, at, days } of members) {
        if (!eligible.has(sessionId)) continue
        const time = Date.parse(at)
        if (!(time <= now) || !(days >= 1)) continue
        const day = Math.floor(time / DAY)
        if (!pinned && !hidden && today - day >= FADE_DAYS) continue
        const previous = unique.get(sessionId)
        if (!previous || day > previous.day || (day === previous.day && days > previous.days)) {
          unique.set(sessionId, { sessionId, day, days })
        }
      }
      if (!unique.size) continue
      const evidence = [...unique.values()].sort((a, b) => b.day - a.day || compare(a.sessionId, b.sessionId))
      candidates.push({
        direction: { key, projectId, id, title: pref?.title?.trim() || title, purpose, pinned, hidden,
          sessionIds: evidence.map(member => member.sessionId) },
        evidence,
      })
    }
  }

  candidates.sort((a, b) => compare(a.direction.key, b.direction.key))
  const visible: AttentionDirection[] = []
  const hidden: AttentionDirection[] = []
  const claimed = new Map<string, Set<string>>()
  const automatic: Candidate[] = []
  function select(direction: AttentionDirection, sessionIds: string[]) {
    if (!sessionIds.length) return
    const ids = claimed.get(direction.projectId) ?? new Set<string>()
    for (const id of sessionIds) ids.add(id)
    claimed.set(direction.projectId, ids)
    visible.push({ ...direction, sessionIds })
  }
  for (const candidate of candidates) {
    const { direction } = candidate
    if (direction.hidden) hidden.push(direction)
    else if (direction.pinned) {
      const ids = claimed.get(direction.projectId)
      select(direction, direction.sessionIds.filter(id => !ids?.has(id)))
    } else automatic.push(candidate)
  }

  // Re-score after each pick so shared sessions cannot qualify a second group.
  for (let i = 0; i < AUTO_LIMIT; i++) {
    let best: Candidate | undefined
    let bestScore = 0
    for (const candidate of automatic) {
      const ids = claimed.get(candidate.direction.projectId)
      if (ids) candidate.evidence = candidate.evidence.filter(member => !ids.has(member.sessionId))
      const value = score(candidate.evidence, today)
      if (value > bestScore) {
        best = candidate
        bestScore = value
      }
    }
    if (!best) break
    select(best.direction, best.evidence.map(member => member.sessionId))
  }
  return visible.concat(hidden)
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Never hide unread chats behind the recency window or the shortcut quota. */
export function resumeChats<T extends { projectId: string; sessionId: string; lastUserMessageAt?: string; latestUnreadAt?: string }>(
  rows: T[], now: number, limit = 4,
): T[] {
  let unreadCount = 0
  const candidates = rows.flatMap(row => {
    const unread = Date.parse(row.latestUnreadAt ?? '')
    if (Number.isFinite(unread)) {
      unreadCount++
      return [{ row, at: unread, priority: 1 }]
    }
    const at = Date.parse(row.lastUserMessageAt ?? '')
    return at <= now && now - at < 7 * DAY ? [{ row, at, priority: 0 }] : []
  })
  return candidates.sort((a, b) => b.priority - a.priority || b.at - a.at
    || compare(a.row.projectId, b.row.projectId) || compare(a.row.sessionId, b.row.sessionId))
    .slice(0, Math.max(limit, unreadCount)).map(item => item.row)
}

/** Local choices are resolved against current navigation, not the organizer.
 * A missing Project or removed chat must never be restored from browser storage. */
export function localFocus(
  chats: ReadonlyMap<string, ReadonlyMap<string, { label: string }>>,
  preferences: ReadonlyMap<string, import('./attention-reader.ts').AttentionPreference>,
): AttentionDirection[] {
  const result: AttentionDirection[] = []
  for (const [key, pref] of preferences) {
    if (!pref.pinned && !pref.hidden) continue
    let pair: unknown
    try { pair = JSON.parse(key) } catch { continue }
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(id => typeof id === 'string')) continue
    const [projectId, id] = pair
    const live = chats.get(projectId)
    if (!live) continue
    const direct = id.startsWith('chat:')
    const members = direct ? [id.slice(5)] : pref.saved?.ids ?? []
    const sessionIds = [...new Set(members.filter(sessionId => live.has(sessionId)))]
    // ID-only legacy pins and groups with no remaining chats still need an unpin action.
    if (!sessionIds.length && (direct || !pref.pinned)) continue
    const title = pref.title?.trim() || (direct ? live.get(sessionIds[0]!)!.label : pref.saved?.name || id)
    result.push({ key, projectId, id, title, sessionIds, purpose: '', pinned: !!pref.pinned, hidden: !!pref.hidden })
  }
  return result
}
