import type { GenerationEvent, GenerationPreview } from '../shared/generation-preview.ts'
import { affectsSessionSummary } from '../shared/session-invalidation.ts'
import { projectionBaseline, projectionKinds, projectionPayload, type ProjectionReader, type ProjectionTopic } from './projections.ts'
import { presenceReportSchema, type PresenceReport } from '../sessions/presence.ts'
import { randomUUID } from 'node:crypto'
import { parseSessionActivityReadModel, type SessionActivityReadModel } from '../sessions/activity-read-model.ts'
import type { Hono } from 'hono'
import type { WebSocket, RawData } from 'ws'
import { upgradeGatewayWebSocket } from '../gateway/websocket.ts'
import { registerRealtimeSocketTicket } from './socket-ticket.ts'
import { parseRealtimeSocketCommand, REALTIME_SUBSCRIBE_BYTES, type RealtimeSubscriptionAck } from './subscription.ts'
import { isRealtimeCursor, isRealtimeTopic, parseRealtimeTopics, realtimeTopicKey, type RealtimeEnvelope, type RealtimeTopic, type RealtimeResource, type RealtimeSessionChange, type RealtimeSessionActivityPayload } from './protocol.ts'

type EventEnvelope = Extract<RealtimeEnvelope, { type: 'event' }>
type ResetReason = Extract<RealtimeEnvelope, { type: 'reset' }>['reason']
type TelemetryKind = 'logs' | 'spans'
export interface RealtimeTelemetry {
  latest(kind: TelemetryKind): number
  query(kind: TelemetryKind, afterId: number, limit: number): { id: number }[]
}
export interface RealtimePublisher {
  activeChatSessions?(): string[]
  chat(sessionId: string, payload: unknown, requestId?: string): void
  invalidateSessions(sessionId?: string, completedTurnId?: string, changes?: readonly RealtimeSessionChange[], finalReply?: true): void
  invalidateActivity(sessionId: string, activity?: SessionActivityReadModel): void
  invalidateIo?(runId: string): void
  invalidateIntegrations?(): void
  invalidateResource?(resource: RealtimeResource): void
  close(): void
}
interface GenerationPublisher {
  generation(sessionId: string, payload: GenerationEvent): void
}
interface Project {
  /** null means access denied; undefined means no active preview. */
  generation?: (sessionId: string) => GenerationPreview | null | undefined
  presence?: (report: PresenceReport, ownerRequest: Request | undefined) => void
  projection?: ProjectionReader
  watermarks: Map<ProjectionTopic['kind'], number>
  summaryRefreshes?: Map<string, { mutation: number; read: Promise<unknown> }>
  conversation?: (sessionId: string) => Promise<{ data?: unknown; error?: string }>
  telemetry?: RealtimeTelemetry
  tails: Map<TelemetryKind, { startedAt: number; count: number; timer: ReturnType<typeof setInterval> }>
}
interface Client {
  authorizeGeneration?: (topic: RealtimeTopic) => boolean
  topics: RealtimeTopic[]
  conversationTopics?: Set<string>
  keys: Set<string>
  send(frame: Uint8Array): boolean
  close(error?: Error): void
  refresh(reason: ResetReason, projectId: string): void
  projectionsChanged?(projectId: string, kinds: readonly ProjectionTopic['kind'][]): void
  inventoryChangedOutside?(projectId: string): void
  removeProject?(projectId: string): void
}
type ProjectionRead = { mutation: number; value: ReturnType<typeof projectionBaseline> }
interface JournalEntry { sequence: number; projectId?: string; key: string; frame: Uint8Array; conversationOnly: boolean }

const inventoryKinds: readonly ProjectionTopic['kind'][] = ['nodes', 'folder-devices', 'io-runs']
const slowSubscriptionMs = 2000

// No topic keys or samples of reader output. Queue = delay from Promise.all
// batch launch to reader dispatch (including earlier synchronous readers).
class ProjectionTiming {
  readonly start = performance.now()
  private launch = this.start
  private attempts = 0
  private readonly kinds = new Map<ProjectionTopic['kind'], {
    reads: number; queueMs: number; callMs: number; readMs: number; baselineMs: number; pending: Set<{ start: number }>
  }>()

  beginBatch() {
    this.launch = performance.now()
    this.attempts++
  }

  beginRead(kind: ProjectionTopic['kind']) {
    let row = this.kinds.get(kind)
    if (!row) {
      row = { reads: 0, queueMs: 0, callMs: 0, readMs: 0, baselineMs: 0, pending: new Set() }
      this.kinds.set(kind, row)
    }
    const start = performance.now()
    row.reads++
    row.queueMs = Math.max(row.queueMs, start - this.launch)
    const sample = { start }
    row.pending.add(sample)
    return {
      finishCall() {
        row.callMs = Math.max(row.callMs, performance.now() - start)
      },
      finishRead() {
        row.pending.delete(sample)
        row.readMs = Math.max(row.readMs, performance.now() - start)
      },
      baseline(data: unknown, previous?: Parameters<typeof projectionBaseline>[1]) {
        const before = performance.now()
        try { return projectionBaseline(data, previous) }
        finally { row.baselineMs = Math.max(row.baselineMs, performance.now() - before) }
      },
    }
  }

  snapshot() {
    const now = performance.now()
    return {
      elapsedMs: Math.round(now - this.start), retries: Math.max(0, this.attempts - 1),
      kinds: Array.from(this.kinds, ([kind, row]) => ({
        kind, reads: row.reads, pending: row.pending.size,
        maxQueueMs: Math.round(row.queueMs),
        // Read includes the synchronous call AND await scheduling (which
        // can overlap other topics); call isolates reader-side blocking.
        maxCallMs: Math.round(row.callMs),
        maxReadMs: Math.round(Math.max(row.readMs, ...Array.from(row.pending, sample => now - sample.start))),
        maxBaselineMs: Math.round(row.baselineMs),
      })),
    }
  }
}

/** One host-owned feed. Publishers are leased to trusted runtime instances;
 * closing a lease invalidates even callbacks already queued by that runtime. */
export class RealtimeHub {
  private readonly epoch = randomUUID()
  private sequence = 0
  // One clock for conversation gaps and projection stamps. Only fixed kinds
  // on live leases are retained, never session IDs, event keys or tombstones.
  private mutation = 0
  private catalogMutation = 0
  private inventoryMutation = 0

  private projectionMutation(topic: ProjectionTopic): number {
    const inventory = inventoryKinds.includes(topic.kind)
    return Math.max(this.catalogMutation, inventory ? this.inventoryMutation : 0,
      this.projects.get(topic.projectId)?.watermarks.get(topic.kind) ?? 0)
  }

  private replayFloor = 0
  private journal: JournalEntry[] = []
  private journalBytes = 0
  private clients = new Set<Client>()
  // Only promoted leases participate in reader lookup, inventory and fan-out.
  private readonly pendingProjects = new Map<string, Project>()
  private projects = new Map<string, Project>()
  private closed = false
  private readonly encoder = new TextEncoder()
  // Fixed reason vocabulary only; never retain peer-controlled identifiers/errors.
  private readonly socketDiagnostics = new Map<string, number>()
  private diagnoseSocket(reason: 'projection-update-failed' | 'subscription-failed' | 'socket-error' | 'subscription-conversation-failed' | 'subscription-projection-failed' | 'subscription-slow-conversation' | 'subscription-slow-projection' | 'projection-batch-unstable', timing?: ProjectionTiming): void {
    const now = Date.now()
    const previous = this.socketDiagnostics.get(reason)
    // Hub-wide suppression also bounds logging across a reconnect storm.
    if (previous !== undefined && now - previous < 30_000) return
    this.socketDiagnostics.set(reason, now)
    if (timing) this.options.diagnostic(reason, timing.snapshot())
    else this.options.diagnostic(reason)
  }
  private readonly options: Required<RealtimeHubOptions>

  constructor(options: RealtimeHubOptions = {}) {
    this.options = {
      journalCount: 2048, journalBytes: 4 * 1024 * 1024,
      clientBytes: 8 * 1024 * 1024, heartbeatMs: 15_000, telemetryMs: 1000,
      diagnostic: (reason, timing) => console.warn(`[realtime] ${reason}${timing ? ` ${JSON.stringify(timing)}` : ''}`), ...options,
      deferProjectReady: options.deferProjectReady ?? false,
      projectExists: options.projectExists ?? (id => this.projects.has(id) || this.pendingProjects.has(id)),
    }
    for (const key of ['journalCount', 'journalBytes', 'clientBytes', 'heartbeatMs', 'telemetryMs'] as const) {
      if (!Number.isSafeInteger(this.options[key]) || this.options[key] < 1) throw new TypeError(`Invalid ${key}`)
    }
  }

  get cursor(): string { return `${this.epoch}:${this.sequence}` }
  get stats() { return { clients: this.clients.size, journalCount: this.journal.length, journalBytes: this.journalBytes, projects: this.projects.size } }

  invalidateProjects(): void {
    if (!this.closed) this.publish({ kind: 'projects' }, { event: 'invalidate' })
  }

  /** Main inventory includes registered folders from every Project. */
  invalidateNodeInventory(): void {
    if (this.closed) return
    for (const projectId of this.projects.keys()) this.publish({ kind: 'resources', projectId }, { event: 'invalidate', resource: 'nodes' })
  }

  projectReady(projectId: string): void {
    if (this.closed) return
    if (this.options.deferProjectReady) {
      const pending = this.pendingProjects.get(projectId)
      if (!pending) return
      this.pendingProjects.delete(projectId)
      this.projects.set(projectId, pending)
    }
    const project = this.projects.get(projectId)
    // Main's workdir online flags change when a runtime becomes available,
    // not when its publisher lease is registered. Other Projects get no reset.
    this.inventoryMutation = ++this.mutation
    if (project) for (const kind of projectionKinds) project.watermarks.set(kind, this.inventoryMutation)
    for (const client of this.clients) {
      if (client.topics.some(topic => topic.projectId === projectId)) client.refresh('project-restored', projectId)
      client.inventoryChangedOutside?.(projectId)
    }
  }

  registerProject(projectId: string, telemetry?: RealtimeTelemetry, conversation?: Project['conversation'], presence?: Project['presence'], projection?: ProjectionReader, generation?: Project['generation']): RealtimePublisher & GenerationPublisher {
    if (this.closed || !isRealtimeTopic({ kind: 'sessions', projectId }) || this.projects.has(projectId) || this.pendingProjects.has(projectId)) {
      throw new TypeError('Invalid or duplicate realtime project')
    }
    const project: Project = { telemetry, conversation, presence, projection, generation, tails: new Map(), watermarks: new Map() }
    if (this.options.deferProjectReady) this.pendingProjects.set(projectId, project)
    else {
      this.catalogMutation = ++this.mutation
      this.projects.set(projectId, project)
      for (const client of this.clients) {
        if (client.topics.some(topic => topic.projectId === projectId)) client.refresh('project-restored', projectId)
      }
    }
    const active = () => !this.closed && this.projects.get(projectId) === project
    return {
      activeChatSessions: () => active() ? [...new Set([...this.clients].flatMap(client =>
        client.topics.flatMap(topic => topic.kind === 'chat' && topic.projectId === projectId &&
          client.conversationTopics?.has(realtimeTopicKey(topic)) ? [topic.sessionId] : [])))] : [],
      generation: (sessionId, payload) => {
        if (!active() || !generation) return
        const topic = { kind: 'chat', projectId, sessionId } as const
        if (!isRealtimeTopic(topic)) return
        const key = realtimeTopicKey(topic)
        let frame: Uint8Array | undefined
        for (const client of this.clients) {
          if (!client.keys.has(key) || client.authorizeGeneration?.(topic) === false) continue
          if (!frame) {
            // Check current ownership/access once, only for observed streams.
            const current = generation(sessionId)
            if (current === null) return
            if (payload.kind === 'snapshot' || payload.kind === 'delta') {
              const { responseId, attemptId, sequence } = payload.preview
              if (!current || current.responseId !== responseId || current.attemptId !== attemptId || current.sequence !== sequence) return
            }
            frame = this.generationFrame(topic, payload)
          }
          client.send(frame)
        }
      },
      chat: (sessionId, payload, requestId) => {
        if (active()) this.publish({ kind: 'chat', projectId, sessionId }, payload, requestId)
      },
      invalidateSessions: (sessionId, completedTurnId, changes, finalReply) => {
        if (active()) this.publish({ kind: 'sessions', projectId }, { event: 'invalidate', sessionId,
          ...(completedTurnId ? { completedTurnId, ...(finalReply ? { finalReply } : {}) } : {}), ...(changes ? { changes } : {}) })
      },
      invalidateActivity: (sessionId, activity) => {
        const snapshot = parseSessionActivityReadModel(activity)
        if (active()) this.publish({ kind: 'sessions', projectId }, { event: 'activity', sessionId,
          ...(snapshot ? { activity: snapshot } : {}) } satisfies RealtimeSessionActivityPayload)
      },
      invalidateIo: runId => {
        if (active()) this.publish({ kind: 'io', projectId }, { event: 'invalidate', runId })
      },
      invalidateIntegrations: () => {
        if (active()) this.publish({ kind: 'integrations', projectId }, { event: 'invalidate' })
      },
      invalidateResource: resource => {
        if (active()) this.publish({ kind: 'resources', projectId }, { event: 'invalidate', resource })
      },
      close: () => {
        if (this.pendingProjects.get(projectId) === project) {
          this.pendingProjects.delete(projectId)
          return
        }
        if (!active()) return
        this.catalogMutation = ++this.mutation
        this.projects.delete(projectId)
        for (const tail of project.tails.values()) clearInterval(tail.timer)
        project.tails.clear()
        this.replayFloor = this.sequence
        this.journal = this.journal.filter(entry => entry.projectId !== projectId)
        this.journalBytes = this.journal.reduce((sum, entry) => sum + entry.frame.byteLength, 0)
        for (const client of [...this.clients]) {
          if (!client.topics.some(topic => topic.projectId === projectId)) continue
          if (this.options.projectExists(projectId)) {
            client.refresh('project-removed', projectId)
            continue
          }
          if (client.removeProject) { client.removeProject(projectId); continue }
          client.send(this.frame({ type: 'reset', reason: 'project-removed', cursor: this.cursor }))
          client.send(this.frame({ type: 'unavailable', cursor: this.cursor,
            topics: client.topics.filter(topic => topic.projectId === projectId) }))
          client.close()
        }
      },
    }
  }

  private frame(envelope: RealtimeEnvelope): Uint8Array {
    return this.encoder.encode(`${envelope.type === 'event' ? `id: ${envelope.cursor}\n` : ''}event: realtime\ndata: ${JSON.stringify(envelope)}\n\n`)
  }

  // Advance the transport cursor for deduplication, not the mutation fence or
  // journal: reconnects reconcile ephemeral state after ordinary history replay.
  private generationFrame(topic: RealtimeTopic, payload: GenerationEvent) {
    return this.frame({ type: 'event', cursor: `${this.epoch}:${++this.sequence}`, topic, payload })
  }

  private syncGeneration(client: Client, topic: RealtimeTopic) {
    if (topic.kind !== 'chat') return
    const read = this.projects.get(topic.projectId)?.generation
    if (!read || client.authorizeGeneration?.(topic) === false) return
    const preview = read(topic.sessionId)
    client.send(this.generationFrame(topic, preview
      ? { event: 'generation', kind: 'snapshot', preview }
      : { event: 'generation', kind: 'reset' }))
  }

  // Stamp before fan-out, including when a subscription is still opening and
  // has no active topics. Fence implicit inputs too, without turning them into
  // extra live pushes (activity, for instance, has a separate live overlay).
  private markProjections(topic: RealtimeTopic, payload: unknown): readonly ProjectionTopic['kind'][] {
    const stamp = ++this.mutation
    if (topic.kind === 'projects') { this.catalogMutation = stamp; return [] }
    const project = this.projects.get(topic.projectId)
    if (!project) return []
    const pushes: ProjectionTopic['kind'][] = []
    switch (topic.kind) {
      case 'logs': case 'spans': case 'chat': return []
      case 'sessions':
        if ((payload as { event: string }).event === 'activity') {
          // Waiting on calls or inputs also enters summary executionStatus.
          project.watermarks.set('session-summary', stamp)
          project.watermarks.set('session-stages', stamp)
          return []
        }
        pushes.push('session-stages', 'io-runs')
        if (affectsSessionSummary(payload)) pushes.push('session-summary')
        break
      case 'io': pushes.push('io-runs'); break
      case 'integrations': pushes.push('channels', 'service-groups', 'session-summary'); break
      case 'resources': {
        // Config/defaults, automation schedules, pending inputs and bot
        // catalogs can enter a pull indirectly. Keep resource fences broad.
        for (const kind of projectionKinds) project.watermarks.set(kind, stamp)
        const { resource } = payload as { resource: RealtimeResource }
        // Main's inventory spans Projects, even before the per-lease fan-out.
        if (resource === 'folders' || resource === 'nodes') this.inventoryMutation = stamp
        if (resource === 'folders') pushes.push('folders', 'io-runs')
        if (resource === 'nodes') pushes.push(...inventoryKinds)
        if (resource === 'channels') pushes.push('channels', 'service-groups')
        if (resource === 'service-groups') pushes.push('service-groups')
        return pushes
      }
      default:
        for (const kind of projectionKinds) project.watermarks.set(kind, stamp)
        return []
    }
    for (const kind of pushes) project.watermarks.set(kind, stamp)
    return pushes
  }

  private publish(topic: RealtimeTopic, payload: unknown, requestId?: string): void {
    if (!isRealtimeTopic(topic)) throw new TypeError('Invalid realtime publication topic')
    const pushes = this.markProjections(topic, payload)
    const event: EventEnvelope = { type: 'event', cursor: `${this.epoch}:${++this.sequence}`, topic, payload, ...(requestId ? { requestId } : {}) }
    const frame = this.frame(event)
    const key = realtimeTopicKey(topic)
    const conversationOnly = !!payload && typeof payload === 'object' && 'event' in payload && (payload.event === 'conversation_summary' || payload.event === 'conversation_history_changed')
    this.journal.push({ sequence: this.sequence, projectId: topic.projectId, key, frame, conversationOnly })
    this.journalBytes += frame.byteLength
    while (this.journal.length > this.options.journalCount || this.journalBytes > this.options.journalBytes) {
      const removed = this.journal.shift()!
      this.journalBytes -= removed.frame.byteLength
      this.replayFloor = Math.max(this.replayFloor, removed.sequence)
    }
    for (const client of this.clients) {
      if (client.keys.has(key) && (!conversationOnly || client.conversationTopics?.has(key))) client.send(frame)
      if (pushes.length && topic.projectId) client.projectionsChanged?.(topic.projectId, pushes)
    }
  }

  private subscribeTelemetry(topic: RealtimeTopic): () => void {
    if (topic.kind !== 'logs' && topic.kind !== 'spans') return () => {}
    const project = this.projects.get(topic.projectId)
    if (!project) return () => {}
    const store = project.telemetry
    if (!store) return () => {}
    const kind = topic.kind
    let tail = project.tails.get(kind)
    if (!tail) {
      let lastId = store.latest(kind)
      const timer = setInterval(() => {
        if (this.projects.get(topic.projectId) !== project) return
        try {
          // Bounded work per tick, with subsequent ticks draining the backlog.
          for (const row of store.query(kind, lastId, 100)) {
            this.publish(topic, row)
            lastId = row.id
          }
        } catch {
          this.options.diagnostic('telemetry-query-failed')
          const key = realtimeTopicKey(topic)
          for (const client of [...this.clients]) {
            if (client.keys.has(key)) client.close(new Error('Realtime telemetry query failed; reconnect and resnapshot'))
          }
        }
      }, this.options.telemetryMs)
      timer.unref?.()
      // Reserve a cursor boundary so a restarted tail cannot replay across its gap,
      // even if another subscriber has already started polling again.
      tail = { startedAt: ++this.sequence, count: 0, timer }
      project.tails.set(kind, tail)
    }
    tail.count++
    return () => {
      if (--tail.count === 0) {
        clearInterval(tail.timer)
        project.tails.delete(kind)
      }
    }
  }

  private resume(topics: RealtimeTopic[], cursor?: string): { reason?: ResetReason; after: number } {
    let reason: ResetReason | undefined
    let after = this.sequence
    if (cursor === undefined) reason = 'initial'
    else if (!isRealtimeCursor(cursor)) reason = 'invalid'
    else {
      const [epoch, sequence] = cursor.split(':')
      after = Number(sequence)
      if (epoch !== this.epoch) reason = 'epoch'
      else if (after > this.sequence) reason = 'invalid'
      else if (after < this.replayFloor) reason = 'expired'
    }
    // Stopped telemetry tails leave an interval that the journal cannot replay.
    if (!reason && topics.some(topic => {
      if (topic.kind !== 'logs' && topic.kind !== 'spans') return false
      const tail = this.projects.get(topic.projectId)?.tails.get(topic.kind)
      return !tail || after < tail.startedAt
    })) reason = 'expired'
    return { reason, after }
  }

  connectSocket(socket: WebSocket, authorizeTopic: (topic: RealtimeTopic) => boolean, ownerRequest?: Request): void {
    if (this.closed) { socket.close(1012); return }
    let ended = false
    let lastId = -1
    let subscriptionTimer: ReturnType<typeof setTimeout> | undefined
    const clearSubscriptionTimer = () => {
      clearTimeout(subscriptionTimer)
      subscriptionTimer = undefined
    }
    const watchSubscription = (phase: 'conversation' | 'projection', timing?: ProjectionTiming) => {
      clearSubscriptionTimer()
      // Diagnostic only: do not alter ACK semantics or disconnect slow readers.
      subscriptionTimer = setTimeout(() => {
        subscriptionTimer = undefined
        if (!ended) this.diagnoseSocket(`subscription-slow-${phase}`, timing)
      }, slowSubscriptionMs)
      subscriptionTimer.unref?.()
    }
    const active = new Map<string, { topic: RealtimeTopic; release(): void }>()
    const decoder = new TextDecoder()
    const projected = new Map<string, { revision: string; data: unknown }>()
    const refreshing = new Map<string, Project>()
    const dirty = new Set<string>()
    const isProjection = (topic: RealtimeTopic): topic is ProjectionTopic => (projectionKinds as readonly string[]).includes(topic.kind)
    const projectionRetries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>()
    function clearProjectionRetry(key: string) {
      clearTimeout(projectionRetries.get(key)?.timer)
      projectionRetries.delete(key)
    }
    function retryProjection(topic: ProjectionTopic) {
      const key = realtimeTopicKey(topic)
      if (ended || !active.has(key) || !authorizeTopic(topic)) return
      const retry = projectionRetries.get(key) ?? { attempt: 0 }
      if (retry.timer !== undefined) return
      projectionRetries.set(key, retry)
      retry.timer = setTimeout(() => {
        retry.timer = undefined
        if (!ended && active.has(key) && authorizeTopic(topic)) void refreshProjection(topic)
        else clearProjectionRetry(key)
      }, Math.min(10_000, 250 * 2 ** Math.min(retry.attempt++, 6)))
      retry.timer.unref?.()
    }
    class ProjectionChanged extends Error {}
    const readProjection = async (topic: ProjectionTopic, batch?: { mutation: number; timing: ProjectionTiming }): Promise<ProjectionRead | undefined> => {
      const project = this.projects.get(topic.projectId)
      if (!project?.projection || !authorizeTopic(topic)) throw new Error('projection_unavailable')
      const before = this.projectionMutation(topic)
      if (batch && before > batch.mutation) return
      const sample = batch?.timing.beginRead(topic.kind)
      // Fan out one project-level pull per scope and mutation. Never reuse a
      // settled read or a subscription snapshot; authorization, baseline and
      // delivery remain per socket, including after the asynchronous read.
      let data: unknown
      if (!batch && topic.kind === 'session-summary') {
        const pending = project.summaryRefreshes ??= new Map()
        const current = pending.get(topic.scope)
        if (current?.mutation === before) data = await current.read
        else {
          const read = Promise.resolve(project.projection(topic))
          pending.set(topic.scope, { mutation: before, read })
          try { data = await read }
          finally { if (pending.get(topic.scope)?.read === read) pending.delete(topic.scope) }
        }
      } else if (sample) {
        try {
          let result: unknown
          try { result = project.projection(topic) }
          finally { sample.finishCall() }
          data = await result
        } finally { sample.finishRead() }
      } else data = await project.projection(topic)
      if (ended || project !== this.projects.get(topic.projectId) || !authorizeTopic(topic)) throw new Error('projection_unavailable')
      if (before !== this.projectionMutation(topic)) return
      const previous = projected.get(realtimeTopicKey(topic))
      const value = sample ? sample.baseline(data, previous) : projectionBaseline(data, previous)
      return { mutation: before, value }
    }
    const refreshProjection = async (topic: ProjectionTopic) => {
      const key = realtimeTopicKey(topic)
      const lease = this.projects.get(topic.projectId)
      if (!lease) return
      dirty.add(key)
      if (refreshing.get(key) === lease || updating || projectionRetries.get(key)?.timer !== undefined) return
      refreshing.set(key, lease)
      try {
        let conflicts = 0
        while (!ended && dirty.delete(key) && active.has(key)) {
          const result = await readProjection(topic)
          if (ended || !active.has(key) || !authorizeTopic(topic)) return
          if (lease !== this.projects.get(topic.projectId)) return
          if (updating) { dirty.add(key); return }
          // An event can land between readProjection resolving and this await.
          if (!result || result.mutation !== this.projectionMutation(topic)) {
            if (++conflicts === 3) throw new ProjectionChanged('projection_changed')
            dirty.add(key)
            continue
          }
          conflicts = 0
          const next = result.value
          dirty.delete(key) // a successful retry already covered earlier invalidations
          clearProjectionRetry(key)
          const previous = projected.get(key)
          if (previous?.revision === next.revision) continue
          const payload = projectionPayload(topic, next.data, previous, next.revision)
          // Private viewer projection: never put inventory in the shared journal.
          send(JSON.stringify({ type: 'event', cursor: `${this.epoch}:${++this.sequence}`, topic, payload }))
          projected.set(key, next)
        }
      } catch (error) {
        // Closing a lease already reset its topics. A late reader from that
        // lease must not tear down the socket during the next startup.
        if (lease !== this.projects.get(topic.projectId)) return
        if (error instanceof ProjectionChanged && !ended && active.has(key)) {
          // Retain the gap even if no more domain events are published; retry
          // this topic with capped backoff instead of spinning or closing WS.
          projected.delete(key)
          dirty.delete(key)
          this.options.diagnostic('projection-update-unstable')
          retryProjection(topic)
        } else if (!ended && active.has(key)) {
          this.diagnoseSocket('projection-update-failed')
          client.close(new Error('Realtime projection failed; reconnect and resnapshot'))
        }
      } finally {
        if (refreshing.get(key) === lease) refreshing.delete(key)
      }
    }

    const send = (text: string) => {
      if (ended || socket.readyState !== socket.OPEN) return false
      if (socket.bufferedAmount + Buffer.byteLength(text) > this.options.clientBytes) {
        this.options.diagnostic('slow-client-disconnected')
        client.close(new Error('Realtime client exceeded bounded queue'))
        return false
      }
      socket.send(text)
      return true
    }
    const remove = (key: string) => {
      active.get(key)?.release()
      active.delete(key)
      clearProjectionRetry(key)
      projected.delete(key)
      dirty.delete(key)
      client.keys.delete(key)
      client.conversationTopics?.delete(key)
    }
    const availability = (projectId: string, reason: ResetReason, removed: boolean) => {
      const topics = [...active.values()].map(entry => entry.topic).filter(topic => topic.projectId === projectId)
      const unavailable: RealtimeTopic[] = []
      for (const topic of topics) {
        const key = realtimeTopicKey(topic)
        const denied = reason === 'project-restored' && this.options.deferProjectReady && !authorizeTopic(topic)
        if (denied || !this.projects.has(projectId)) unavailable.push(topic)
        if (removed || denied) remove(key)
        else {
          const entry = active.get(key)!
          entry.release()
          entry.release = this.subscribeTelemetry(topic)
        }
      }
      client.topics = [...active.values()].map(entry => entry.topic)
      send(JSON.stringify({ type: 'topic-reset', cursor: this.cursor, topics, reason, unavailable }))
      // Restoration is followed by the client's explicit snapshot command.
      // Its failure stays on the per-topic ACK path rather than starting a
      // parallel potentially fatal push before it can ACK.
      for (const topic of topics) if (isProjection(topic)) {
        const key = realtimeTopicKey(topic)
        clearProjectionRetry(key)
        dirty.delete(key)
        projected.delete(key)
      }
    }
    const cleanup = () => {
      if (ended) return
      ended = true
      clearSubscriptionTimer()
      clearInterval(heartbeat)
      this.clients.delete(client)
      socket.off('message', onMessage)
      for (const key of active.keys()) remove(key)
    }
    const client: Client = {
      topics: [], keys: new Set(), conversationTopics: new Set(), authorizeGeneration: authorizeTopic,
      // Clients share the journal's serialized events; unwrap the SSE framing.
      send: frame => {
        const text = decoder.decode(frame)
        return send(text.slice(text.indexOf('\ndata: ') + 7, -2))
      },
      close: error => {
        cleanup()
        if (error) socket.terminate()
        else socket.close(1012)
      },
      refresh: (reason, projectId) => {
        try { availability(projectId, reason, false) }
        catch { client.close(new Error('Realtime project refresh failed')) }
      },
      inventoryChangedOutside: projectId => {
        // No baseline during a reset or unavailable lease: leave recovery to
        // the explicit snapshot command or the already scheduled retry.
        for (const [key, { topic }] of active) {
          if (topic.projectId !== projectId && projected.has(key) && isProjection(topic) && inventoryKinds.includes(topic.kind)) {
            void refreshProjection(topic)
          }
        }
      },
      projectionsChanged: (projectId, kinds) => {
        for (const { topic } of active.values()) {
          if (topic.projectId === projectId && isProjection(topic) && kinds.includes(topic.kind)) void refreshProjection(topic)
        }
      },
      removeProject: projectId => availability(projectId, 'project-removed', true),
    }
    let updating = false
    const onMessage = async (data: RawData, binary: boolean) => {
      let command: ReturnType<typeof parseRealtimeSocketCommand>
      try {
        if (binary || !Buffer.isBuffer(data) || data.byteLength > REALTIME_SUBSCRIBE_BYTES) throw new TypeError('Invalid realtime frame')
        const text = data.toString('utf8')
        const message = JSON.parse(text)
        if (message?.type === 'presence') {
          const topic = { kind: 'sessions', projectId: message.projectId }
          const report = presenceReportSchema.safeParse(message.report)
          if (isRealtimeTopic(topic) && report.success && authorizeTopic(topic)) {
            this.projects.get(topic.projectId)?.presence?.(report.data, ownerRequest)
          }
          return
        }
        if (updating) throw new TypeError('Concurrent subscription command')
        command = parseRealtimeSocketCommand(text)
        if (command.id <= lastId) throw new TypeError('Non-monotonic subscription ID')
      } catch {
        cleanup()
        socket.close(1008, 'Invalid subscription update')
        return
      }
      try {
        lastId = command.id
        const projects = [...this.projects.values()]
        const ack: RealtimeSubscriptionAck = {
          type: 'subscribed', id: lastId, cursor: this.cursor, added: [], removed: [], rejected: [],
          // Main supports both snapshot commands before the first runtime
          // registers. Clients need these flags to request them on restoration.
          ...(this.options.deferProjectReady || projects.some(project => project.projection) ? { projectionSnapshots: true } : {}),
          ...(this.options.deferProjectReady || projects.some(project => project.conversation) ? { conversationOpen: true } : {}),
          ...(projects.some(project => project.presence) ? { socketPresence: true } : {}),
        }
        const desired = new Map<string, typeof command.subscriptions[number]>()
        for (const entry of command.subscriptions) {
          const { topic } = entry
          if (!authorizeTopic(topic) || (topic.kind !== 'projects' && !this.projects.has(topic.projectId) && !this.options.projectExists(topic.projectId))) {
            ack.rejected.push(topic)
          } else desired.set(realtimeTopicKey(topic), entry)
        }
        // A project can become ready while another project's read is pending.
        // Pin missing leases for this command; new topics aren't addressable
        // by topic-reset until the socket has received their membership ACK.
        const waiting = new Set<string>()
        if (this.options.deferProjectReady) for (const { topic } of desired.values()) {
          if (topic.projectId && !this.projects.has(topic.projectId)) waiting.add(topic.projectId)
        }
        const opening = new Set<string>()
        let conversationMutation = this.mutation
        // Only a known, starting Project waits for restoration. Rejected opens
        // still get their ordered error entry, without invoking a reader.
        const topics = 'conversations' in command && command.conversations?.filter(topic => !waiting.has(topic.projectId))
        if (topics && topics.length) {
          updating = true
          watchSubscription('conversation')
          // A stable journal interval avoids publishing an async snapshot on
          // the wrong side of an append, rollover, or activity notification.
          for (let attempt = 0; attempt < 3; attempt++) {
            const before = this.sequence
            const reads = await Promise.all(topics.map(async topic => {
              const key = realtimeTopicKey(topic)
              const project = desired.has(key) ? this.projects.get(topic.projectId) : undefined
              try {
                const result = await project?.conversation?.(topic.sessionId)
                return { topic, project, result: result ?? { error: 'conversation_unavailable' } }
              } catch { return { topic, project, result: { error: 'conversation_unavailable' } } }
            }))
            if (ended) return
            if (before < this.replayFloor || this.journal.some(event => event.sequence > before && topics.some(topic =>
              event.key === realtimeTopicKey(topic) || event.key === realtimeTopicKey({ kind: 'sessions', projectId: topic.projectId })))) continue
            ack.conversations = reads.map(({ topic, project, result }) => {
              const key = realtimeTopicKey(topic)
              if (!project || project !== this.projects.get(topic.projectId) || !authorizeTopic(topic)) {
                return { topic, error: 'conversation_unavailable' }
              }
              if ('data' in result && result.data !== undefined) opening.add(key)
              return { topic, ...result }
            })
            break
          }
          ack.conversations ??= topics.map(topic => ({ topic, error: 'conversation_changed' }))
          if (ack.conversations.some(entry => entry.error)) this.diagnoseSocket('subscription-conversation-failed')
          clearSubscriptionTimer()
          conversationMutation = this.mutation
          updating = false
        }
        let unstableBatch = false
        const projectionReads: Array<{ topic: ProjectionTopic; value: { revision: string; data: unknown } }> = []
        const projectionTopics = [...desired].flatMap(([key, { topic, snapshot }]) =>
          isProjection(topic) && !waiting.has(topic.projectId) && (!active.has(key) || snapshot) ? [topic] : [])
        updating = true
        const timing = projectionTopics.length ? new ProjectionTiming() : undefined
        if (timing) watchSubscription('projection', timing)
        // Validate the entire batch at one cut. Carry detached results only
        // within this command and only while their dependencies stay unchanged.
        const stable = new Map<ProjectionTopic, ProjectionRead>()
        for (let attempt = 0; timing && attempt < 3; attempt++) {
          const before = this.mutation
          timing.beginBatch()
          const batch = { mutation: before, timing }
          const reads = await Promise.all(projectionTopics.map(async topic => {
            try {
              let result = stable.get(topic)
              if (result?.mutation !== this.projectionMutation(topic)) {
                result = await readProjection(topic, batch)
                if (!result) return { topic, error: 'projection_unavailable' }
                stable.set(topic, result)
              }
              return { topic, value: result.value }
            } catch { return { topic, error: 'projection_unavailable' } }
          }))
          if (ended) return
          if (projectionTopics.some(topic => this.projectionMutation(topic) > before)) {
            if (attempt === 2) {
              // Do not tear down the same host's chat/resource streams when a
              // busy projection batch cannot get a common stable watermark.
              // The client uses bounded HTTP until the next authoritative push.
              unstableBatch = true
              this.diagnoseSocket('projection-batch-unstable', timing)
              ack.projections = projectionTopics.map(topic => ({ topic, error: 'projection_unavailable' }))
              for (const topic of projectionTopics) {
                const key = realtimeTopicKey(topic)
                projected.delete(key)
                dirty.delete(key)
              }
            }
            continue
          }
          for (const entry of reads) {
            if (entry.value) projectionReads.push({ topic: entry.topic, value: entry.value })
            else { ack.projections ??= []; ack.projections.push({ topic: entry.topic, error: entry.error }) }
          }
          break
        }
        // Synchronous readers and baseline serialization can block the event
        // loop through the deadline; the ACK microtask would cancel the timer.
        if (timing && subscriptionTimer !== undefined && performance.now() - timing.start >= slowSubscriptionMs) {
          this.diagnoseSocket('subscription-slow-projection', timing)
        }
        clearSubscriptionTimer()
        if (ended) return
        if (!unstableBatch && ack.projections?.some(entry => entry.error)) this.diagnoseSocket('subscription-projection-failed')
        const recheck = this.options.deferProjectReady ? [...desired.values()].map(entry => entry.topic) : projectionTopics
        for (const topic of recheck) {
          if (authorizeTopic(topic)) continue
          const key = realtimeTopicKey(topic)
          desired.delete(key)
          opening.delete(key)
          ack.rejected.push(topic)
        }
        if (ack.projections) ack.projections = ack.projections.filter(entry => desired.has(realtimeTopicKey(entry.topic)))
        if (ack.conversations && conversationMutation !== this.mutation) {
          ack.conversations = ack.conversations.map(({ topic }) => ({ topic, error: 'conversation_changed' }))
          opening.clear()
        }
        if (this.options.deferProjectReady && ack.conversations) {
          ack.conversations = ack.conversations.map(entry => desired.has(realtimeTopicKey(entry.topic))
            ? entry : { topic: entry.topic, error: 'conversation_unavailable' })
        }
        updating = false
        for (const [key, entry] of active) if (!desired.has(key)) {
          ack.removed.push(entry.topic)
          remove(key)
        }
        const restored: RealtimeTopic[] = []
        const replayAfter = new Map<string, number>()
        for (const [key, { topic, cursor, conversation }] of desired) {
          if (conversation) client.conversationTopics!.add(key)
          if (active.has(key)) continue
          const { reason, after } = this.resume([topic], opening.has(key) || isProjection(topic) ? this.cursor : cursor)
          const unavailable = topic.kind !== 'projects' && (waiting.has(topic.projectId) || !this.projects.has(topic.projectId))
          if (unavailable && this.projects.has(topic.projectId)) restored.push(topic)
          active.set(key, { topic, release: this.subscribeTelemetry(topic) })
          client.keys.add(key)
          ack.added.push({ topic, ...(reason ? { reason } : {}), ...(unavailable ? { unavailable: true } : {}) })
          if (!reason && !unavailable) replayAfter.set(key, after)
        }
        for (const key of opening) client.conversationTopics!.add(key)
        client.topics = [...active.values()].map(entry => entry.topic)
        if (replayAfter.size) for (const event of this.journal) {
          const after = replayAfter.get(event.key)
          if (after !== undefined && event.sequence > after && (!event.conversationOnly || client.conversationTopics?.has(event.key)) && !client.send(event.frame)) return
        }
        for (const { topic, value } of projectionReads) {
          const key = realtimeTopicKey(topic)
          if (!desired.has(key)) continue
          clearProjectionRetry(key)
          if (stable.get(topic)?.mutation === this.projectionMutation(topic)) dirty.delete(key)
          projected.set(key, value)
          ack.projections ??= []
          ack.projections.push({ topic, snapshot: { event: 'snapshot', ...value } })
        }
        // Last synchronous read, after *all* async projections and immediately
        // before the ACK. Deltas during opening never require a history retry.
        for (const entry of ack.conversations ?? []) {
          const { topic, data } = entry
          if (topic.kind !== 'chat' || !data || typeof data !== 'object') continue
          const read = this.projects.get(topic.projectId)?.generation
          if (!read) continue
          if (!authorizeTopic(topic)) {
            delete entry.data
            entry.error = 'conversation_unavailable'
          } else entry.data = { ...data, generation: read(topic.sessionId) ?? null }
        }
        ack.cursor = this.cursor
        if (!send(JSON.stringify(ack))) return
        if (restored.length && !send(JSON.stringify({ type: 'topic-reset', reason: 'project-restored',
          cursor: this.cursor, topics: restored, unavailable: [] }))) return
        // Include failed opens even on previously added topics: a capability
        // discovery ACK can precede observer initialization.
        const reconcile = new Set(ack.added.map(({ topic }) => realtimeTopicKey(topic)))
        for (const { topic, error } of ack.conversations ?? []) if (error) reconcile.add(realtimeTopicKey(topic))
        for (const key of reconcile) {
          const topic = desired.get(key)?.topic
          if (topic && !opening.has(key)) this.syncGeneration(client, topic)
        }
        if (unstableBatch) for (const topic of projectionTopics) if (desired.has(realtimeTopicKey(topic)) && this.projects.has(topic.projectId)) {
          retryProjection(topic)
        }
        for (const key of dirty) {
          const topic = active.get(key)?.topic
          if (topic && isProjection(topic)) void refreshProjection(topic)
        }
      } catch {
        if (!ended) this.diagnoseSocket('subscription-failed')
        client.close(new Error('Realtime subscription failed'))
      } finally {
        clearSubscriptionTimer()
      }
    }
    const heartbeat = setInterval(() => send(JSON.stringify({ type: 'heartbeat', cursor: this.cursor })), this.options.heartbeatMs)
    heartbeat.unref?.()
    this.clients.add(client)
    socket.on('message', onMessage)
    socket.once('close', cleanup)
    socket.on('error', () => {
      if (ended) return
      this.diagnoseSocket('socket-error')
      client.close(new Error('Realtime socket failed'))
    })
  }

  connect(topics: RealtimeTopic[], signal: AbortSignal, cursor?: string, authorizeGeneration?: Client['authorizeGeneration']): Response {
    if (this.closed) return Response.json({ error: 'realtime_stopping' }, { status: 503 })
    // Also validate direct callers; the HTTP route is not the trust boundary.
    topics = parseRealtimeTopics(JSON.stringify(topics))
    // A vanished Project must not reject the entire multiplexed SSE reconnect.
    // Unknown-only requests keep their existing 404; mixed streams mark just
    // the absent topics unavailable and cannot publish any data for them.
    if (topics.length > 0 && !topics.some(topic => topic.kind === 'projects' || this.projects.has(topic.projectId) || this.options.projectExists(topic.projectId))) {
      return Response.json({ error: 'unknown_realtime_project' }, { status: 404 })
    }
    const { reason, after } = this.resume(topics, cursor)
    let client: Client
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        let ended = false
        let heartbeat: ReturnType<typeof setInterval> | undefined
        const releases: Array<() => void> = []
        const abort = () => client.close()
        const subscribe = () => {
          for (const release of releases.splice(0)) release()
          for (const topic of topics) releases.push(this.subscribeTelemetry(topic))
        }
        const sendAvailability = () => {
          const unavailable = topics.filter(topic => topic.kind !== 'projects' && !this.projects.has(topic.projectId))
          if (unavailable.length) client.send(this.frame({ type: 'unavailable', cursor: this.cursor, topics: unavailable }))
          client.send(this.frame({ type: 'ready', cursor: this.cursor }))
          for (const topic of topics) this.syncGeneration(client, topic)
        }
        client = {
          topics, keys: new Set(topics.map(realtimeTopicKey)), authorizeGeneration,
          close: error => {
            if (ended) return
            ended = true
            this.clients.delete(client)
            if (heartbeat) clearInterval(heartbeat)
            signal.removeEventListener('abort', abort)
            for (const release of releases) release()
            try { if (error) controller.error(error); else controller.close() } catch { /* cancelled */ }
          },
          send: frame => {
            if (ended) return false
            if (frame.byteLength > (controller.desiredSize ?? 0)) {
              this.options.diagnostic('slow-client-disconnected')
              client.close(new Error('Realtime client exceeded bounded queue; reconnect and resnapshot'))
              return false
            }
            controller.enqueue(frame)
            return true
          },
          refresh: reason => {
            if (ended) return
            try {
              subscribe()
              client.send(this.frame({ type: 'reset', reason, cursor: this.cursor }))
              sendAvailability()
            } catch (error) { client.close(error instanceof Error ? error : new Error(String(error))) }
          },
        }
        if (signal.aborted) { client.close(); return }
        this.clients.add(client)
        signal.addEventListener('abort', abort, { once: true })
        try {
          subscribe()
          if (reason) client.send(this.frame({ type: 'reset', cursor: this.cursor, reason }))
          else for (const entry of this.journal) {
            if (entry.sequence > after && client.keys.has(entry.key) && !entry.conversationOnly) client.send(entry.frame)
          }
          sendAvailability()
          if (!ended) {
            heartbeat = setInterval(() => client.send(this.frame({ type: 'heartbeat', cursor: this.cursor })), this.options.heartbeatMs)
            heartbeat.unref?.()
          }
        } catch (error) { client.close(error instanceof Error ? error : new Error(String(error))) }
      },
      cancel: () => client?.close(),
    }, { highWaterMark: this.options.clientBytes, size: frame => frame.byteLength })
    return new Response(stream, { headers: {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
    } })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const client of [...this.clients]) client.close()
    for (const project of this.projects.values()) {
      for (const tail of project.tails.values()) clearInterval(tail.timer)
    }
    this.pendingProjects.clear()
    this.projects.clear()
    this.journal = []
    this.journalBytes = 0
  }
}

export interface RealtimeHubOptions {
  /** Main starts serving catalog subscriptions before its runtime leases are ready. */
  deferProjectReady?: boolean
  projectExists?: (projectId: string) => boolean
  journalCount?: number
  journalBytes?: number
  clientBytes?: number
  heartbeatMs?: number
  telemetryMs?: number
  diagnostic?: (reason: string, timing?: ReturnType<ProjectionTiming['snapshot']>) => void
}

export { REALTIME_SOCKET_PATH } from './socket-ticket.ts'

export function registerRealtimeRoute(
  app: Hono, hub: RealtimeHub, authorize: (request: Request) => boolean | Promise<boolean>,
  socketAccess?: {
    authorize(request: Request): boolean | Promise<boolean>
    authorizeTopic(request: Request, topic: RealtimeTopic): boolean
    ownerSignal?(request: Request): AbortSignal | undefined
  },
): void {
  if (socketAccess) registerRealtimeSocketTicket(app, {
    authorize: socketAccess.authorize,
    allowDirect: true,
    ownerSignal: socketAccess.ownerSignal,
    upgrade: (c, ownerRequest, lifetimeSignal, protocol) => upgradeGatewayWebSocket(app, c, socket => {
      // Electron's upgrade has no verified frame. Bind the socket to the
      // separately authenticated HTTP principal's lifetime instead.
      const revoke = () => socket.close(1008, 'Session ended')
      if (lifetimeSignal?.aborted) { revoke(); return }
      lifetimeSignal?.addEventListener('abort', revoke, { once: true })
      socket.once('close', () => lifetimeSignal?.removeEventListener('abort', revoke))
      hub.connectSocket(socket, topic => !lifetimeSignal?.aborted && socketAccess.authorizeTopic(ownerRequest, topic), ownerRequest)
    }, protocol),
  })
  app.get('/api/live', async c => {
    if (!await authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
    const query = c.req.queries()
    if ((query.topics?.length ?? 0) !== 1 || (query.cursor?.length ?? 0) > 1) {
      return c.json({ error: 'Invalid realtime query' }, 400)
    }
    let topics: RealtimeTopic[]
    try { topics = parseRealtimeTopics(c.req.query('topics')) }
    catch { return c.json({ error: 'Invalid realtime topics' }, 400) }
    // Bind the already authenticated SSE request to the same topic checks
    // as WS (including its request-scoped owner identity). Mobile SSE owners
    // may be authorized by authorizeTopic without a socket upgrade grant.
    const request = c.req.raw
    if (socketAccess && topics.some(topic => topic.kind === 'chat')) await socketAccess.authorize(request)
    return hub.connect(topics, request.signal, c.req.query('cursor') ?? c.req.header('Last-Event-ID'),
      socketAccess && (topic => socketAccess.authorizeTopic(request, topic)))
  })
}
