import { z } from 'zod'
import { attentionBriefSchema, type AttentionBrief, type BriefItem } from '../../src/projects/attention-brief.ts'
import { hostBase, projectBase } from './api-url.ts'
import { projectJson, type ProjectRecord } from './projects.ts'
import { isAttentionChat, automationShortcuts } from './sidebar-attention.ts'
import type { SidebarSession } from './folders-sidebar.ts'

export type Entry = Omit<BriefItem, 'kind'> & {
  kind: BriefItem['kind'] | 'chat' | 'automation'
  projectId: string; project: string; key: string; jobId?: string
  destinations: { id: string; title: string }[]
}
export type FollowUp = (projectId: string, sessionId: string, text: string) => Promise<boolean>
export const entryKey = (projectId: string, id: string) => JSON.stringify([projectId, id])
export const preferenceKey = (base: string, projectId: string) => `shadow:brief:1:${JSON.stringify([hostBase(base), projectId])}`
const choice = z.object({ seen: z.string().max(128).optional(), priorState: z.string().max(40).optional(), following: z.boolean().optional(), until: z.number().finite().optional() }).strict()
export type Choice = z.infer<typeof choice>
export function parseChoices(text: string | null): Map<string, Choice> {
  return new Map(z.array(z.tuple([z.string().max(800), choice])).max(500).parse(JSON.parse(text ?? '[]')))
}
export async function loadBrief(base: string, projectId: string, signal: AbortSignal, request = fetch) {
  const value = await projectJson(projectBase(base, projectId), '/api/work/briefing', { signal }, request)
  const brief = attentionBriefSchema.parse(value)
  if (brief.projectId !== projectId) throw new Error('Unexpected briefing scope')
  return brief
}

const DAY = 86_400_000
export function entriesFor(project: Pick<ProjectRecord, 'name' | 'id'>, brief: AttentionBrief, sessions: SidebarSession[], now: number, keepChat: (key: string) => boolean = () => false): Entry[] {
  if (brief.projectId !== project.id) return []
  const scope = { project: project.name, projectId: project.id }
  const chats = new Map(sessions.filter(s => isAttentionChat(s, project.id) && (!s.projectId || s.projectId === project.id)).map(s => [s.sessionId, s]))
  const claimed = new Map<string, string>()
  const rows: Entry[] = []
  const add = (item: Omit<Entry, 'key' | 'projectId' | 'project' | 'destinations'>) => {
    const destinations = item.sessionIds.flatMap(id => {
      const chat = chats.get(id)
      return chat ? [{ id, title: chat.label }] : []
    })
    if (item.kind !== 'work' && item.kind !== 'automation' && !destinations.length) return
    // The session projection may be ahead of the debounced briefing. Don't
    // show prose for missing sources or let a newer human turn wait on it.
    if (item.kind === 'topic' && item.homeMarkdown) {
      if (destinations.length !== item.sessionIds.length) return
      if (item.stale || destinations.some(({ id }) => (chats.get(id)?.lastUserMessageAt ?? '') > (item.at ?? ''))) {
        item = { ...item, stale: true, homeMarkdown: undefined }
      }
    }
    for (const { id } of destinations) {
      // A newer citation from another member cannot cover a stale chat.
      if (item.kind === 'topic' && item.stale) continue
      const at = item.at ?? ''
      if (!claimed.has(id) || at > claimed.get(id)!) claimed.set(id, at)
    }
    rows.push({ ...item, ...scope, key: entryKey(project.id, item.id), destinations })
  }
  for (const item of brief.items) add(item)
  // A new conversation needn't wait for classification or win a place in the organizer window.
  for (const [id, chat] of chats) {
    const at = chat.lastUserMessageAt, age = now - Date.parse(at ?? '')
    // An older Work summary must not hide a newer human message. Keep an
    // explicitly followed chat distinct from inferred cards, even after regrouping.
    const keep = keepChat(entryKey(project.id, 'chat:' + id))
    if (!at || !Number.isFinite(age) || age < 0 || (!keep && (age >= 7 * DAY || at <= (claimed.get(id) ?? '')))) continue
    add({ id: `chat:${id}`, kind: 'chat', title: chat.label, state: 'recent', markdown: chat.createdBySessionId ? '' : chat.focus ?? '', at, version: at, sessionIds: [id] })
  }
  for (const shortcut of automationShortcuts(sessions, project.id)) {
    add({ id: `automation:${shortcut.jobId}`, kind: 'automation', title: shortcut.title, state: 'result', markdown: '',
      at: shortcut.latestUnreadAt, version: shortcut.latestUnreadAt, jobId: shortcut.jobId, sessionIds: [shortcut.sessionId] })
  }
  return rows
}

export const sections = ['needs', 'updates', 'current', 'earlier', 'later'] as const
export type Section = typeof sections[number]
export function sectionFor(item: Entry, pref: Choice, now: number): Section {
  if (item.kind === 'request') return 'needs'
  if ((pref.until ?? 0) > now) return 'later'
  if (pref.seen === item.version) return 'earlier'
  const age = now - Date.parse(item.at ?? '')
  if (item.kind === 'automation' || (pref.seen && pref.seen !== item.version)) return 'updates'
  if (pref.following || item.state === 'blocked') return 'current'
  if (item.kind === 'chat' || item.stale || item.state === 'in_progress' || item.state === 'planned' || item.state === 'pending') {
    return item.kind === 'work' || age < 7 * DAY ? 'current' : 'earlier'
  }
  return age < 7 * DAY ? 'updates' : 'earlier'
}
export function groupEntries(rows: Entry[], prefs: Map<string, Choice>, now: number) {
  const groups = new Map(sections.map(section => [section, [] as Entry[]]))
  for (const row of rows) groups.get(sectionFor(row, prefs.get(row.key) ?? {}, now))!.push(row)
  for (const list of groups.values()) list.sort((a, b) => Number(b.kind === 'request') - Number(a.kind === 'request')
    || Number(!!prefs.get(b.key)?.following) - Number(!!prefs.get(a.key)?.following)
    || (b.at ?? '').localeCompare(a.at ?? '') || a.key.localeCompare(b.key))
  return groups
}
