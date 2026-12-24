import { AsyncLocalStorage } from 'node:async_hooks'
import { getProjectScope, type ProjectScope } from '../projects/scope.ts'
import type { TeamStore } from './team-store.ts'

// Bind by runtime generation, never by project id alone (two instances may both have 'default').
const bindings = new WeakMap<ProjectScope, TeamStore>()
const requests = new AsyncLocalStorage<{ store: TeamStore; user: string }>()
export function bindTeam(scope: ProjectScope, store: TeamStore) { bindings.set(scope, store) }
export function runTeam<T>(store: TeamStore, user: string, action: () => T): T {
  return requests.run({ store, user }, action)
}
export function teamActor() { return requests.getStore()?.user }
/** Project lifetime tasks must not inherit the user who clicked Create or Retry. */
export function outsideTeamRequest<T>(start: () => T) { return requests.exit(start) }
function bound(projectId: string) {
  const scope = getProjectScope()
  const request = requests.getStore()
  const store = scope ? bindings.get(scope) : request?.store
  if (request && (request.store !== store || (scope && scope.projectId !== projectId))) throw new Error('Team scope mismatch')
  if (store && scope && (scope.closed || scope.projectId !== projectId)) throw new Error('Inactive team project')
  return store
}
export function teamOwner(projectId: string, sessionId: string) {
  const store = bound(projectId)
  return store?.owner(projectId, sessionId) ?? (sessionId.startsWith('web:') ? store?.initial() : undefined)
}
export function teamMemberSession(projectId: string, sessionId: string) {
  return bound(projectId)?.isMember(projectId, sessionId) ?? false
}
export class TeamReadOnly extends Error {
  constructor() { super('This conversation belongs to another user. Quote it in your own conversation.') }
}

/** A fork is independent. Only execution children inherit the originating conversation. */
export function teamClaim(projectId: string, sessionId: string, parentSessionId?: string) {
  const store = bound(projectId)
  if (!store) return
  const actor = teamActor()
  const parent = parentSessionId ? teamOwner(projectId, parentSessionId) : undefined
  if (!sessionId.startsWith('web:') && !parent) return
  const user = parent ?? actor ?? store.initial()!
  const existing = store.owner(projectId, sessionId)
  if (existing && existing !== user) throw new TeamReadOnly()
  if (existing) return
  if (actor || (parentSessionId && store.isMember(projectId, parentSessionId))) store.claim(projectId, sessionId, user)
  else store.recordLegacy(projectId, [sessionId])
}

export function teamGuard(projectId: string, targetSessionId: string, sourceSessionId?: string) {
  const store = bound(projectId)
  if (!store) return
  const owner = store.owner(projectId, targetSessionId)
  if (!owner && !targetSessionId.startsWith('web:')) return
  const sender = sourceSessionId ? teamOwner(projectId, sourceSessionId) : teamActor() ?? store.initial()
  if (!owner && !sourceSessionId) return teamClaim(projectId, targetSessionId)
  if (!sender || sender !== (owner ?? store.initial())) throw new TeamReadOnly()
}

// This capability never travels over HTTP. Only the HTTPS adapter stamps a specific
// Request, and only the project gateway can propagate it when stripping its prefix.
const grants = new WeakMap<Request, () => boolean>()
export function grantTeamRequest(request: Request, live: () => boolean) { grants.set(request, live) }
export function inheritTeamRequest(source: Request, target: Request) {
  const live = grants.get(source)
  if (live) grants.set(target, live)
}
export function authorizedTeamRequest(request: Request) { return grants.get(request)?.() === true }
export function teamAccess() { return requests.getStore() }
