import { shallowReactive, shallowReadonly } from 'vue'
import { t } from './i18n.ts'
import { budgetLiveHttp } from './live-http-budget.ts'
import { createResource } from './resources/engine.ts'
import type { ProjectionTopic } from '../../src/realtime/projection-wire.ts'
import type { LiveObserver, LiveSubscription, LiveStatus, LiveResetReason } from './live-client.ts'

export interface ProjectionPool {
  observeHost?(base: string, callback: (status: LiveStatus) => void): () => void
  client(base: string): { subscribe(topic: import('../../src/realtime/protocol.ts').RealtimeTopic, observer: LiveObserver): LiveSubscription }
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** A private baseline per live owner. Push commits cancel older HTTP generations.
 * HTTP is only the bounded initial/unsupported/error recovery route. */
export function createLiveProjection<T>(pool: ProjectionPool, options: {
  base: string; topic: ProjectionTopic; parse(value: unknown): T
  load(signal: AbortSignal): Promise<T>; key?: 'sessionId' | 'id'; field?: 'sessions' | 'runs'
  /** Optional replacement against the exact validated wire base. Undefined uses the full keyed merge. */
  replaceRow?(wire: Record<string, unknown>, row: Record<string, unknown>): unknown
  /** Clear private read bases even if removal interrupts the very first load. */
  onRevoke?(): void
  fallbackMs?: number; legacy?: boolean; failed?(error: unknown): void; reconcile?(value: T): T; changed?(value: T | undefined): void
}) {
  let revision: string | undefined, wire: unknown, disposed = false
  const lifetime = new AbortController()
  let resolve!: () => void
  const first = new Promise<void>(done => { resolve = done })
  const optionsPoolObservation = !!pool.observeHost
  let initialized = false, live = false, readyFailure = false, revoked = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let poll = false, recovering = false, recoverySeen = false, dirtyDuringRead = false
  const recoveryWaiters = new Set<() => void>()
  function settleRecovery() { for (const done of recoveryWaiters) done(); recoveryWaiters.clear() }
  function clearTimer() { clearTimeout(timer); timer = undefined; poll = false }
  function offlinePoll() {
    if (!live && optionsPoolObservation && !revoked && !disposed) {
      poll = true
      timer = setTimeout(fallback, 30_000)
    }
  }
  // Bare embedded adapters lack a transport status/recovery wave to stagger,
  // but use the same host concurrency ceiling.
  const sessions = options.topic.kind === 'session-summary' || options.topic.kind === 'session-stages'
  const subscribedAt = performance.now()
  async function readProjection(signal: AbortSignal): Promise<T> {
    if (!sessions) return budgetLiveHttp(options.base, signal, options.load, optionsPoolObservation)
    const initial = resource.state.value === undefined && resource.state.readRevision === 1
    const snapshotWaitMs = initial ? Math.round(performance.now() - subscribedAt) : undefined
    for (let attempt = 1; ; attempt++) {
      const queued = performance.now()
      let dispatched = queued
      try {
        return await budgetLiveHttp(options.base, signal, transport => {
          dispatched = performance.now()
          return options.load(transport)
        }, optionsPoolObservation, initial ? 20_000 : undefined)
      } catch (error) {
        if (signal.aborted || !record(error) || error.name !== 'TimeoutError') throw error
        try {
          console.warn(`Session projection timeout ${JSON.stringify({ topic: options.topic.kind, initial, attempt,
            snapshotWaitMs, queueMs: Math.round(dispatched - queued), httpMs: Math.round(performance.now() - dispatched) })}`)
        } catch { /* diagnostic only */ }
        if (!initial || attempt > 1) throw new Error(t('Loading conversations timed out. Check Main and retry.'))
        // Release the host slot during backoff. A pushed snapshot, reset or
        // disposal aborts this generation, including its pending retry.
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(delay); reject(signal.reason) }
          const delay = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, 1_000)
          signal.addEventListener('abort', abort, { once: true })
        })
      }
    }
  }
  const resource = createResource(readProjection, 0, { initialLoading: true, reconcile: options.reconcile, onError(error) {
    if (record(error) && (error.status === 401 || error.status === 403)) clearTimer()
    options.failed?.(error)
  } })
  const state = shallowReactive({ ...resource.state })
  let notified: T | undefined
  const stop = resource.subscribe(next => { Object.assign(state, next); if (next.value !== notified) { notified = next.value; options.changed?.(next.value) } })
  function fallback() {
    if (disposed || revoked) return
    clearTimer(); recovering = false
    revision = undefined; wire = undefined
    // Duplicate fallback signals (deadline, unsupported ACK, reset) never
    // abort or invalidate a queued/active read from the same recovery.
    if (dirtyDuringRead || !initialized || !resource.state.loading) resource.invalidate('projection-fallback')
    dirtyDuringRead = false
    initialized = true; resolve()
    settleRecovery()
    offlinePoll()
  }
  function recover(change = false) {
    if (disposed || revoked) return
    // A real legacy change still invalidates an older HTTP response even
    // when we first attempt to recover through an authorized WS snapshot.
    if (change && initialized && resource.state.loading) dirtyDuringRead = true
    if (recovering) return
    revision = undefined; wire = undefined
    clearTimer()
    if (subscription.refreshProjection?.() || !initialized) {
      recovering = true
      timer = setTimeout(fallback, options.fallbackMs ?? 10_000)
    } else if (change) {
      // A real legacy change is not a recovery signal. If it arrives during
      // the HTTP read it still requires the resource engine's trailing read.
      dirtyDuringRead = false
      resource.invalidate('legacy-invalidation')
      offlinePoll()
    } else fallback()
  }
  function recoverGap() {
    if (optionsPoolObservation && recoverySeen) return
    recoverySeen = true
    recover()
  }
  function apply(payload: unknown) {
    if (disposed) return
    try {
      if (!record(payload) || typeof payload.revision !== 'string' || !payload.revision) throw new Error('Invalid projection revision')
      let next: unknown
      if (payload.event === 'snapshot') next = payload.data
      else if (payload.event === 'delta' && payload.base === revision && record(wire) && options.key && options.field
        && Array.isArray(wire[options.field]) && Array.isArray(payload.upsert) && Array.isArray(payload.removed)) {
        const key = options.key
        const replacement = payload.upsert[0]
        if (options.replaceRow && payload.upsert.length === 1 && !payload.removed.length
          && record(replacement) && typeof replacement[key] === 'string' && replacement[key]) {
          next = options.replaceRow(wire, replacement)
        }
        if (next === undefined) {
          const rows = new Map((wire[options.field] as unknown[]).map(row => {
            if (!record(row) || typeof row[key] !== 'string') throw new Error('Invalid projection row')
            return [row[key], row] as const
          }))
          const removed = new Set<string>()
          for (const id of payload.removed) {
            if (typeof id !== 'string' || removed.has(id) || !rows.delete(id)) throw new Error('Invalid removed projection row')
            removed.add(id)
          }
          const seen = new Set<string>()
          for (const row of payload.upsert) {
            if (!record(row) || typeof row[key] !== 'string' || !row[key] || seen.has(row[key]) || removed.has(row[key])) throw new Error('Invalid projection row')
            seen.add(row[key]); rows.set(row[key], row)
          }
          next = { ...wire, [options.field]: [...rows.values()] }
        }
      } else throw new Error('Projection base mismatch')
      const parsed = options.parse(next)
      revoked = false
      wire = next; revision = payload.revision
      clearTimer(); recovering = dirtyDuringRead = false
      resource.replace(parsed)
      initialized = true; resolve()
      settleRecovery()
    } catch {
      if (record(payload) && payload.event === 'snapshot') { readyFailure = true; fallback() }
      else recover()
    }
  }
  function resetProjection(reason?: LiveResetReason) {
    if (reason === 'project-removed') {
      revoked = true
      clearTimer(); recovering = dirtyDuringRead = false
      revision = undefined; wire = undefined
      resource.revoke('Project is unavailable')
      initialized = true; resolve()
      settleRecovery()
      options.onRevoke?.()
    } else {
      if (reason === 'project-restored') { revoked = false; recoverySeen = false }
      if (revoked) return
      if (reason === undefined && revision === undefined && initialized) {
        // The session domain uses this reset when its HTTP generation is
        // known obsolete. Cancel that generation once per observed gap.
        if (optionsPoolObservation && recoverySeen) return
        recoverySeen = true
        clearTimer(); recovering = dirtyDuringRead = false
        resource.reset('projection-reset')
        offlinePoll()
      } else recoverGap()
    }
  }
  const subscription = pool.client(options.base).subscribe(options.topic, {
    projectionSnapshot: apply, projectionUnavailable(authorized) {
      // An accepted WS topic can be available even when its snapshot read
      // fails. Only that ACK (or a real restoration) can lift a topology revoke.
      if (authorized) revoked = false
      readyFailure = true; fallback()
    }, event: event => apply(event.payload),
    reset: resetProjection, reconnected: recoverGap,
  })
  const legacyKind = options.topic.kind === 'io-runs' ? 'io' : options.topic.kind.startsWith('session-') ? 'sessions' : 'resources'
  const legacy = options.legacy === false ? undefined : pool.client(options.base).subscribe({ kind: legacyKind, projectId: options.topic.projectId }, {
    event(event) {
      if (revision !== undefined) return
      const payload = event.payload
      if (legacyKind !== 'resources' || record(payload) && (payload.resource === (options.topic.kind === 'folder-devices' ? 'nodes' : options.topic.kind) || options.topic.kind === 'folder-devices' && payload.resource === 'folders')) recover(true)
    },
    reset(reason) {
      if (reason === 'project-removed' || reason === 'project-restored') resetProjection(reason)
      else if (initialized && revision === undefined) recoverGap()
    },
    reconnected() { if (revision === undefined) recoverGap() },
  })
  timer = setTimeout(fallback, options.fallbackMs ?? 10_000)
  // Readiness acknowledges a subscription, not a missing data deadline. A
  // negotiated server owns the initial snapshot; explicit unsupported/failure
  // signals and the bounded transport deadline are the HTTP recovery routes.
  void subscription.ready(lifetime.signal).then(() => {
    // Legacy adapters without the projection capability use HTTP on ready.
    if (!disposed && !readyFailure && revision === undefined && !subscription.refreshProjection) {
      fallback()
    }
  }, () => {
    if (!disposed && !readyFailure && revision === undefined) fallback()
  })
  const unobserve = pool.observeHost?.(options.base, status => {
    const next = status.phase === 'live'
    if (live && !next) recoverySeen = false
    live = next
    if (live && poll) clearTimer()
    if (!live && initialized && !revoked && timer === undefined) timer = setTimeout(fallback, options.fallbackMs ?? 10_000)
  })
  return {
    state: shallowReadonly(state),
    async read() { await first; await resource.read() },
    refresh() {
      recover(true)
      const wait = recovering ? new Promise<void>(done => { recoveryWaiters.add(done) }) : Promise.resolve()
      return first.then(() => wait).then(() => resource.read())
    },
    invalidate() { recover(true) }, reset: resetProjection,
    update: resource.update,
    replace(value: T) { resource.replace(value) },
    get hasSnapshot() { return revision !== undefined },
    dispose() { disposed = true; lifetime.abort(); clearTimer(); unobserve?.(); subscription.close(); legacy?.close(); resource.dispose(); stop(); resolve(); settleRecovery() },
  }
}
