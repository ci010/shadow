import { reactive, shallowReactive, type InjectionKey } from 'vue'

import { apiUrl } from './api-url.ts'

export const webTeam = typeof document !== 'undefined' && document.querySelector?.('meta[name="shadow-team"]')?.getAttribute('content') === '1'
export let teamMode = webTeam
export const desktopTeam = reactive({ role: '' as '' | 'main' | 'child', base: '' })
export const teamQuoteKey: InjectionKey<(projectId: string, text: string) => Promise<void>> = Symbol('team-quote')
type Project = { id: string; name: string; subscribed: boolean }
type Personal = { readAt?: number; following?: boolean }
type State = { user: string; initialUser: string; owners: Record<string, string>; personal: Record<string, Personal> }
type Profile = { displayName: string; completed: boolean }
type LegacyChild = { id: string; node: string; label: string; user: string }
export const team = reactive({
  user: '', projects: [] as Project[], profile: undefined as Profile | undefined,
  displayNames: {} as Record<string, string>, portalUsers: [] as string[], legacyChildren: [] as LegacyChild[],
})
const states = shallowReactive(new Map<string, State>())
const pending = new Map<string, Promise<void>>()
const revisions = new Map<string, number>()
export const teamErrors = reactive(new Set<string>())
const stateUrl = (id: string) => `/projects/${encodeURIComponent(id)}/api/team/state`
const object = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item)
const name = (v: unknown): v is string => typeof v === 'string' && !!v.trim()

export function displayNameFor(user: string): string {
  return Object.hasOwn(team.displayNames, user) ? team.displayNames[user]! : user
}
export function memberLabel(user: string): string {
  const display = displayNameFor(user)
  return display === user ? user : `${display} · ${user}`
}
function isProfile(value: unknown): value is Profile {
  return object(value) && name(value.displayName) && typeof value.completed === 'boolean'
}
function isDirectory(value: unknown): value is Record<string, string> {
  return object(value) && Object.values(value).every(name)
}
export function applyAccountProfile(user: string, profile: unknown, names: unknown = team.displayNames) {
  if (!isProfile(profile) || !isDirectory(names)) throw new Error('Invalid account profile')
  if (team.user !== user) return
  team.profile = profile
  team.displayNames = { ...names, [user]: profile.displayName }
}

// Only the original desktop owner's legacy preferences are eligible. Never
// consult unscoped storage on a miss: deleted drafts must stay deleted.
function migrateOwnerStorage() {
  const marker = 'shadow.team:legacy-owner-v1'
  try {
    const storage = localStorage
    if (storage.getItem(marker) !== null) return
    // Claim first so a partial copy (e.g. quota exceeded) cannot later be
    // replayed for a different account or restore a since-deleted draft.
    storage.setItem(marker, team.user)
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i))
    for (const key of keys) {
      if (!key || !(key === 'theme' || key === 'shadow.locale' || key.startsWith('shadow:composer:v1:')
        || key.startsWith('shadow:draft-settings:v1:') || key.startsWith('shadow.reply-reads.v1:')
        || key.startsWith('shadow:attention:v1:') || key === 'shadow:notification-sounds:v1'
        || key === 'shadow:task-notifications:v1' || key === 'shadow.live-timeouts'
        || key.startsWith('shadow:projects-sidebar:') || key.startsWith('shadow:bot-sidebar:')
        || key.startsWith('shadow:otio-description:1:'))) continue
      const target = storageKeyForUser(key)
      const value = storage.getItem(key)
      if (value !== null && storage.getItem(target) === null) storage.setItem(target, value)
    }
  } catch { /* Local preferences may be unavailable; do not block sign-in. */ }
}

export function storageKeyForUser(key: string) {
  return teamMode ? `shadow.team:${encodeURIComponent(team.user)}:${key}` : key
}
export function userStorage() {
  if (!teamMode) return localStorage
  if (!team.user) throw new Error('Missing member')
  return {
    getItem: (key: string) => localStorage.getItem(storageKeyForUser(key)),
    setItem: (key: string, value: string) => localStorage.setItem(storageKeyForUser(key), value),
    removeItem: (key: string) => localStorage.removeItem(storageKeyForUser(key)),
  }
}
export function memberFetch(request: typeof fetch, origin: string, unauthorized: () => void): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, origin)
    if (url.origin !== origin) return request(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.delete('Authorization')
    if (team.user) headers.set('X-Shadow-User', encodeURIComponent(team.user))
    const response = await request(input, { ...init, headers, credentials: 'same-origin', cache: 'no-store' })
    if (response.status === 401) unauthorized()
    return response
  }
}
async function api(path: string, body?: object) {
  const response = await fetch(desktopTeam.role ? apiUrl(desktopTeam.base, path) : path, { signal: AbortSignal.timeout(15000), ...(body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) })
  if (!response.ok) throw new Error(`Team API: ${response.status}`)
  return body ? undefined : response.json()
}
export async function discoverTeam(base: string, role: 'main' | 'child', signal?: AbortSignal) {
  const response = await fetch(apiUrl(base, '/api/team'), { signal: signal ?? AbortSignal.timeout(10000), cache: 'no-store' })
  // Unconfigured/older Main installations retain their original desktop mode.
  if (response.status === 404 && !teamMode) return
  if (!response.ok) throw new Error('Desktop identity unavailable')
  const info: unknown = await response.json()
  if (!object(info)) throw new Error('Invalid workspace identity')
  if (info.enabled === false && !teamMode) return
  if (info.desktop !== role) throw new Error('Unexpected workspace role')
  setTeam(info, role)
  desktopTeam.base = base
  desktopTeam.role = role
  teamMode = true
  if (!webTeam && info.legacyOwner === true && info.initialUser === team.user && info.user === team.user) migrateOwnerStorage()
}
export async function loadTeam() { setTeam(await api('/api/team'), desktopTeam.role) }
function setTeam(info: unknown, role: typeof desktopTeam.role) {
  if (!object(info) || !name(info.user) || !Array.isArray(info.projects) || !info.projects.every(p =>
    object(p) && name(p.id) && name(p.name) && typeof p.subscribed === 'boolean')) throw new Error('Invalid team')
  if (team.user && info.user !== team.user) { location.reload(); return }
  team.user = info.user
  team.projects = info.projects
  if (info.profile !== undefined) applyAccountProfile(info.user, info.profile, info.displayNames ?? {})
  const main = role === 'main' && info.desktop === 'main' && !webTeam
  team.portalUsers = main && Array.isArray(info.portalUsers) && info.portalUsers.every(name) ? info.portalUsers : []
  team.legacyChildren = main && Array.isArray(info.legacyChildren) ? info.legacyChildren.filter((child): child is LegacyChild =>
    object(child) && name(child.id) && name(child.node) && name(child.label) && name(child.user)) : []
}
export async function subscribe(id: string, subscribed: boolean) {
  await api(desktopTeam.role ? '/api/team/account/subscribe' : '/identity/subscribe', { id, subscribed })
  const project = team.projects.find(p => p.id === id)
  if (project) project.subscribed = subscribed
}
export function parseState(data: unknown): State {
  if (!object(data) || !name(data.user) || !name(data.initialUser) || !object(data.owners) || !object(data.personal)
    || !Object.values(data.owners).every(name) || !Object.values(data.personal).every(p => object(p)
      && (p.readAt === undefined || (typeof p.readAt === 'number' && Number.isSafeInteger(p.readAt) && p.readAt >= 0 && p.readAt <= 8.64e15))
      && (p.following === undefined || typeof p.following === 'boolean'))) throw new Error('Invalid member state')
  return data as State
}
export function refreshTeamState(id: string, force = false) {
  if (!teamMode || !id || (!force && pending.has(id))) return
  const revision = revisions.get(id)
  const task = api(stateUrl(id)).then(data => {
    if (pending.get(id) !== task || revision !== revisions.get(id)) return
    const state = parseState(data)
    if (state.user !== team.user) { location.reload(); return }
    states.set(id, state)
    teamErrors.delete(id)
  }).catch(() => { if (pending.get(id) === task) teamErrors.add(id) })
    .finally(() => { if (pending.get(id) === task) pending.delete(id) })
  pending.set(id, task)
}
export function ownerFor(state: State | undefined, sessionId: string) {
  if (!state || !sessionId) return
  return Object.hasOwn(state.owners, sessionId) ? state.owners[sessionId] : sessionId.startsWith('web:') ? state.initialUser : undefined
}
export function sessionOwner(projectId: string | undefined, sessionId: string, draft = '') {
  const state = states.get(projectId ?? '')
  if (sessionId && draft === sessionId && (!state || !Object.hasOwn(state.owners, sessionId))) return
  return ownerFor(state, sessionId)
}
export function otherOwner(projectId: string | undefined, sessionId: string, draft = '') {
  if (!teamMode) return
  const owner = sessionOwner(projectId, sessionId, draft)
  return owner === team.user ? undefined : owner
}
export function canWriteSession(projectId: string | undefined, sessionId: string, localDraft = '') {
  if (!teamMode || !sessionId) return true
  const state = states.get(projectId ?? '')
  // Before admission only the composer which allocated this new ID can retry it.
  // A server claim always wins over the optimistic draft.
  if (localDraft === sessionId && (!state || !Object.hasOwn(state.owners, sessionId))) return true
  return ownerFor(state, sessionId) === team.user
}
// Only for confirmed channel settings; never grant general session writes.
export function canConfigureUnownedChannel(projectId: string, sessionId: string) {
  if (webTeam || desktopTeam.role !== 'main' || !sessionId || sessionId.startsWith('web:') || teamErrors.has(projectId)) return false
  const state = states.get(projectId)
  return !!state && state.user === team.user && state.initialUser === team.user && !Object.hasOwn(state.owners, sessionId)
}
export function personal(projectId: string | undefined, sessionId: string): Personal {
  const records = states.get(projectId ?? '')?.personal
  return records && Object.hasOwn(records, sessionId) ? records[sessionId]! : {}
}
export function confirmMemberRead(id: string, sessionId: string, readAt: number) {
  const state = states.get(id)
  if (!teamMode || !state || !Number.isFinite(readAt)) return
  const previous = personal(id, sessionId)
  if ((previous.readAt ?? -1) >= readAt) return
  revisions.set(id, (revisions.get(id) ?? 0) + 1)
  states.set(id, { ...state, personal: { ...state.personal, [sessionId]: { ...previous, readAt } } })
}
export async function updatePersonal(id: string, sessionId: string, patch: Personal) {
  if (!teamMode || !sessionId || !states.has(id)) return
  const advance = () => revisions.set(id, (revisions.get(id) ?? 0) + 1)
  advance()
  try {
    await api(stateUrl(id), { sessionId, ...patch })
    const state = states.get(id)!
    const previous = personal(id, sessionId)
    const next = { ...previous, ...patch }
    if (patch.readAt !== undefined) next.readAt = Math.max(previous.readAt ?? 0, patch.readAt)
    states.set(id, { ...state, personal: { ...state.personal, [sessionId]: next } })
    teamErrors.delete(id)
  } catch { teamErrors.add(id) }
  finally { advance() }
}
export function teamReady(id: string) { return states.has(id) }
