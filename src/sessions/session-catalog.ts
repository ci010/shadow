import { resolveAutomationSession } from '../cron/contracts.ts'
import { delegationOwner } from './execution-scope.ts'
import { sessionTopic } from './session-metadata.ts'
import type { ArchivedStateQuery, SessionState, SessionStore } from './session-store.ts'

export type SessionSummary = Pick<SessionState,
  | 'channelSource' | 'projectId' | 'sessionId' | 'name' | 'topic' | 'focus' | 'description' | 'segmentIndex'
  | 'lastActivityAt' | 'finalReplyTimes' | 'folderId' | 'sessionKind' | 'createdBySessionId' | 'teamParentSessionId'
  | 'initiativeId' | 'automation' | 'automationReplyTo' | 'agentType' | 'mode' | 'completed' | 'executionStatus'>

/** Project a state already read by a history consumer; avoids archive N+1 reads. */
export function sessionSummary(state: SessionState): SessionSummary {
  return {
    ...(state.projectId ? { projectId: state.projectId } : {}),
    sessionId: state.sessionId,
    channelSource: state.channelSource,
    topic: sessionTopic(state),
    name: state.topic ?? state.name ?? state.generatedTitle ?? state.chatName,
    focus: state.focus,
    description: state.mode === 'task' || state.mode === 'call' ? state.description : undefined,
    segmentIndex: state.segmentIndex, lastActivityAt: state.lastActivityAt,
    finalReplyTimes: state.finalReplyTimes?.slice(),
    folderId: state.folderId, initiativeId: state.initiativeId, automation: state.automation,
    ...(state.automationReplyTo ? { automationReplyTo: state.automationReplyTo } : {}),
    agentType: state.agentType, mode: state.mode, completed: state.completed, executionStatus: state.executionStatus,
    createdBySessionId: state.createdBySessionId,
    teamParentSessionId: state.teamParentSessionId,
  }
}

/** Execution keys normally have a single owner. Allocate an ordered set only for fan-out. */
class Links {
  private readonly entries = new Map<string, string | Set<string>>()

  clear() { this.entries.clear() }

  get(key: string): Iterable<string> | undefined {
    const ids = this.entries.get(key)
    return typeof ids === 'string' ? [ids] : ids
  }

  update(key: string | undefined, id: string, add: boolean) {
    if (key === undefined) return
    const ids = this.entries.get(key)
    if (add) {
      if (ids === undefined) this.entries.set(key, id)
      else if (typeof ids !== 'string') ids.add(id)
      else if (ids !== id) this.entries.set(key, new Set([ids, id]))
    } else if (ids === id || (ids instanceof Set && ids.delete(id) && !ids.size)) {
      this.entries.delete(key)
    }
  }
}

/** Candidate IDs only. Execution keys and ownership links are immutable after
 * migration; receipts, permissions and completion always use current live rows. */
export class LiveSessionLinks {
  private readonly executions = new Links()
  private readonly delegates = new Links()
  private readonly teams = new Links()
  private indexed = false

  constructor(private readonly states: () => Record<string, SessionState>) {}

  reset() {
    this.executions.clear()
    this.delegates.clear()
    this.teams.clear()
    this.indexed = true
    const rows = this.states()
    const snapshot = Object.values(rows)
    for (const state of snapshot) {
      if (rows[state.sessionId] !== state) this.indexed = false
      this.update(state, true)
    }
    return snapshot
  }

  private update(state: SessionState, add: boolean) {
    this.executions.update(state.executionKey, state.sessionId, add)
    this.delegates.update(delegationOwner(state), state.sessionId, add)
    this.teams.update(state.teamParentSessionId, state.sessionId, add)
  }

  set(state: SessionState) {
    const id = state.sessionId
    const rows = this.states()
    const old = rows[id]
    rows[id] = state
    if (old === state) return
    // Replacements retain their original property position. Array-index names
    // also don't append in Object.values order. Rebuild on these rare changes.
    if (old) {
      if (old.executionKey !== state.executionKey || delegationOwner(old) !== delegationOwner(state)
        || old.teamParentSessionId !== state.teamParentSessionId) this.reset()
    } else if (String(Number(id) >>> 0) === id) this.reset()
    else this.update(state, true)
  }

  remove(id: string) {
    const rows = this.states()
    if (rows[id]) this.update(rows[id], false)
    delete rows[id]
  }

  execution(key: string) {
    const rows = this.states()
    if (!this.indexed) return Object.values(rows).find(state => state.executionKey === key)
    for (const id of this.executions.get(key) ?? []) {
      const state = rows[id]
      if (state && state.executionKey === key) return state
    }
  }

  teamIds(owner: string) { return this.teams.get(owner) }

  children(owner: string): SessionState[] {
    const rows = this.states()
    if (!this.indexed) return Object.values(rows).filter(state => delegationOwner(state) === owner)
    const result: SessionState[] = []
    for (const id of this.delegates.get(owner) ?? []) {
      const state = rows[id]
      if (state && delegationOwner(state) === owner) result.push(state)
    }
    return result
  }
}

type ArchiveReader = Pick<SessionStore, 'archiveRevision' | 'queryArchivedStates' | 'readArchivedState' | 'countArchivedStates' | 'archiveFeatureStates'>

/** Read-only Project inventory. Live rows win; archived rows never enter the live registry. */
export class SessionCatalog {
  constructor(private readonly projectId: string | undefined, private readonly store: ArchiveReader,
    private readonly liveStates: () => SessionState[], private readonly links?: Pick<LiveSessionLinks, 'children'>) {}

  private summaryArchive?: { revision: string; states: SessionState[] }

  /** Read-only navigation snapshot. Never hydrates archived executions into live maps. */
  async listSummaryStates(): Promise<SessionState[]> {
    const revision = await this.store.archiveRevision?.()
    let archived = revision !== undefined && this.summaryArchive?.revision === revision
      ? this.summaryArchive.states : undefined
    if (!archived) {
      archived = []
      if (this.store.queryArchivedStates) for (let offset = 0; ; offset += 1000) {
        const page = await this.store.queryArchivedStates({ projectId: this.projectId, offset, limit: 1000 })
        archived.push(...page)
        if (page.length < 1000) break
      }
      // Do not publish a cache entry if a write crossed the paged read.
      if (revision !== undefined && revision === await this.store.archiveRevision?.()) {
        this.summaryArchive = Buffer.byteLength(JSON.stringify(archived)) <= 16 * 1024 * 1024
          ? { revision, states: archived } : undefined
      }
    }
    const states = new Map(this.liveStates().map(state => [state.sessionId, state]))
    for (const state of archived) if (!states.has(state.sessionId)) states.set(state.sessionId, state)
    return [...states.values()]
  }

  /** Explicit history enumeration. Startup and live controllers must use listSessions. */
  listHistoryStates(query: { jobId?: string } = {}): Promise<SessionState[]> {
    const live = this.liveStates().filter(state => !query.jobId || resolveAutomationSession(state)?.jobId === query.jobId)
    return this.withArchived(live, query)
  }

  historyChildren(parentId: string): Promise<SessionState[]> {
    const live = this.links?.children(parentId) ?? this.liveStates().filter(state => delegationOwner(state) === parentId)
    return this.withArchived(live, { parentId })
  }

  private async withArchived(live: SessionState[], query: Pick<ArchivedStateQuery, 'jobId' | 'parentId'>) {
    const states = new Map(live.map(state => [state.sessionId, state]))
    if (this.store.queryArchivedStates) for (let offset = 0; ; offset += 1000) {
      const page = await this.store.queryArchivedStates({ ...query, projectId: this.projectId, offset, limit: 1000 })
      for (const state of page) if (!states.has(state.sessionId)) states.set(state.sessionId, state)
      if (page.length < 1000) break
    }
    return [...states.values()]
  }

  /** One archived representative per feature; deleted jobs remain discoverable. */
  async automationFeatureStates(): Promise<SessionState[]> {
    return [...this.liveStates(), ...await this.store.archiveFeatureStates?.(this.projectId) ?? []]
  }

  /** Indexed archive page merged with already-live legacy/unsettled metadata. */
  async querySessionHistoryStates(query: ArchivedStateQuery = {}) {
    if (query.projectId && this.projectId && query.projectId !== this.projectId) throw new Error('History project mismatch')
    const projectId = this.projectId ?? query.projectId
    const limit = query.limit ?? 100, offset = query.offset ?? 0
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid history page')
    const candidates = query.parentId && this.links ? this.links.children(query.parentId) : this.liveStates()
    const live = candidates.filter(state => (!projectId || state.projectId === projectId)
      && (!query.jobId || resolveAutomationSession(state)?.jobId === query.jobId)
      && (!query.parentId || delegationOwner(state) === query.parentId)
      && (!query.executionKey || state.executionKey === query.executionKey)
      && (!query.from || (resolveAutomationSession(state)?.startedAt ?? '') >= query.from)
      && (!query.before || (resolveAutomationSession(state)?.startedAt ?? '') < query.before))
    const known = new Set(live.map(state => state.sessionId))
    const archived: SessionState[] = []
    const selection = { ...query, projectId }
    let duplicates = 0
    for (const state of live) if (state.statePersistence && await this.store.readArchivedState?.(state.sessionId)) duplicates++
    const total = live.length + (await this.store.countArchivedStates?.(selection) ?? 0) - duplicates
    if (this.store.queryArchivedStates) for (let cursor = 0; archived.length < offset + limit;) {
      const count = Math.min(1000, offset + limit - archived.length)
      const page = await this.store.queryArchivedStates({ ...selection, offset: cursor, limit: count })
      for (const state of page) if (!known.has(state.sessionId)) archived.push(state)
      cursor += page.length
      if (page.length < count) break
    }
    // SQLite uses BINARY (UTF-8 byte) ordering, not locale-dependent collation.
    const descending = (a: string, b: string) => Buffer.compare(Buffer.from(b), Buffer.from(a))
    const states = [...live, ...archived].sort((a, b) => descending(
      resolveAutomationSession(a)?.startedAt ?? a.lastActivityAt ?? '',
      resolveAutomationSession(b)?.startedAt ?? b.lastActivityAt ?? '') || descending(a.sessionId, b.sessionId))
    return { states: states.slice(offset, offset + limit), total }
  }

  async listHistorySessions(): Promise<SessionSummary[]> {
    return (await this.listHistoryStates()).filter(state => !state.retirement).map(sessionSummary)
  }
}
