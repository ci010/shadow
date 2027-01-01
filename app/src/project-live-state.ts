import { createResource } from './resources/engine.ts'
import { createSnapshotReader } from './snapshot-reader.ts'
import { unkeyedWork } from '../../src/shared/snapshot-wire.ts'
import { affectsSessionResource, affectsSessionSummary } from './session-invalidation.ts'
import { createLiveProjection } from './live-projection.ts'
import { createSessionSummaryLoader } from './session-summary-snapshot.ts'
import { createInitialLiveSnapshot } from './initial-live-snapshot.ts'
import { t } from './i18n.ts'
import { shallowReactive, shallowReadonly } from 'vue'
import { hostBase, projectBase } from './api-url.ts'
import { isRecord } from './folders-sidebar.ts'
import { createConditionalProjectJson, createProjectsClient, projectJson } from './projects.ts'
import { parseSessionActivity, recoveredSessionStage } from './session-activity.ts'
import type { LiveClient, LiveObserver } from './live-client.ts'
import { projectWorkLiveOverviewSchema } from '../../src/projects/work-overview.ts'
import { parseSessionActivityReadModel, type SessionActivityReadModel } from '../../src/sessions/activity-read-model.ts'

/** Vue publication bridge. Scheduling, cancellation and commit ownership live in the engine. */
export function createSnapshot<T>(load: (signal: AbortSignal) => Promise<T>, delayMs: number, options: { initialLoading?: boolean; reconcile?: (value: T) => T; version?: (value: T) => string | undefined } = {}) {
  const resource = createResource(load, delayMs, options)
  const state = shallowReactive({ ...resource.state })
  const unsubscribe = resource.subscribe(next => Object.assign(state, next))
  return {
    state: shallowReadonly(state), read: resource.read, invalidate: resource.invalidate,
    update: resource.update,
    // Existing domain adapters use refresh as an invalidation, including during reads.
    refresh() { resource.invalidate('manual'); return resource.read() },
    reset: resource.reset, pause: resource.pause,
    dispose() { resource.dispose(); unsubscribe() },
  }
}

export function createProjectLiveState(
  pool: { client: (base: string) => Pick<LiveClient, 'subscribe'> },
  options: { request?: typeof fetch; delayMs?: number } = {},
) {
  const request = options.request ?? fetch
  const delay = options.delayMs ?? 50
  const catalogs = new Map<string, ReturnType<typeof createCatalog>>()
  const projects = new Map<string, ReturnType<typeof createProject>>()
  let disposed = false

  function createCatalog(base: string) {
    const snapshot = createSnapshot(signal => createProjectsClient(base, request).list(signal), delay, { initialLoading: true })
    const gate = createInitialLiveSnapshot({ refresh: () => snapshot.invalidate() })
    const subscription = pool.client(base).subscribe({ kind: 'projects' }, {
      event: () => gate.invalidate(), reset: gate.reset, reconnected: gate.reconnected,
    })
    gate.attach(subscription)
    return { snapshot: { ...snapshot, read: async () => { await gate.getPromise(); await snapshot.read() } }, users: 0, dispose() { gate.dispose(); subscription.close(); snapshot.dispose() } }
  }
  function createProject(base: string, projectId: string, summaryScope: 'full' | 'navigation') {
    const scope = projectBase(base, projectId)
    const summaryLoader = createSessionSummaryLoader(scope, projectId, request, summaryScope)
    type Activity = ReturnType<typeof parseSessionActivity>
    const unknownActivity = new Set<string>()
    let directory: Set<string> | undefined
    let order: string[] = []
    let latestActivity: Activity | undefined
    // Only private null-prototype records are mutated. Never write through an
    // HTTP/304 base or an already published record, even for '__proto__' IDs.
    function projectField<T>(source: Record<string, T>, fallback?: T, previous?: Record<string, T>, id?: string): Record<string, T> {
      if (previous && id !== undefined && (!directory?.has(id)
        || (Object.hasOwn(previous, id) ? previous[id] : undefined) === (source[id] ?? fallback))) return previous
      const next = Object.create(null)
      for (const key of order) {
        const value = source[key] ?? fallback
        if (value !== undefined) next[key] = value
      }
      return Object.freeze(Object.setPrototypeOf(next, Object.prototype))
    }
    function projectActivity(value: Activity, previous?: Activity, id?: string): Activity {
      return {
        stages: projectField(value.stages, 'inactive', previous?.stages, id),
        activeRequestIds: projectField(value.activeRequestIds, undefined, previous?.activeRequestIds, id),
        recoveries: projectField(value.recoveries, undefined, previous?.recoveries, id),
      }
    }
    let topology: 'project-removed' | 'project-restored' | undefined
    function receivedRestoredSnapshots() {
      // A rejected domain ready() won't resolve again. Wait for both validated
      // projections so opening the gate cannot reset a still-recovering peer.
      if (topology === 'project-restored' && !started && sessions.hasSnapshot && activity.hasSnapshot) gate.received()
    }
    const sessions = createLiveProjection(pool, { base, topic: { kind: 'session-summary', projectId, scope: summaryScope },
      changed: receivedRestoredSnapshots,
      legacy: false, parse: summaryLoader.parse, replaceRow: summaryLoader.replaceRow, load: summaryLoader.load,
      // Clear on removal, never on restoration: an authorized ACK may already
      // have installed the replacement snapshot before the domain reset.
      onRevoke() {
        summaryLoader.clear()
        directory = undefined
        order = []
        unknownActivity.clear()
        if (latestActivity) activity.update(() => projectActivity(latestActivity!))
      },
      field: 'sessions', key: 'sessionId', reconcile(value) {
        const changed = !directory || order.length !== value.length || value.some((row, i) => row.sessionId !== order[i])
        if (changed) {
          order = value.map(session => session.sessionId)
          if (directory?.size !== order.length || order.some(id => !directory!.has(id))) directory = new Set(order)
        }
        if ([...unknownActivity].some(id => !directory!.has(id))) sessions.invalidate()
        unknownActivity.clear()
        if (changed && latestActivity) activity.update(() => projectActivity(latestActivity!))
        return value
      },
    })
    // Each read owns its overlay. Events arriving after HTTP started must win,
    // even if the response was captured before a fast tool finished.
    let overlay = new Map<string, SessionActivityReadModel>()
    function applyActivity(value: Activity, id: string, model: SessionActivityReadModel) {
      value.stages[id] = model.waitingForCall ? 'waiting-for-call' : recoveredSessionStage(model.stage, model.recovery)
      if (model.activeRequestId === null) delete value.activeRequestIds[id]
      else value.activeRequestIds[id] = model.activeRequestId
      if (model.recovery === null) delete value.recoveries[id]
      else value.recoveries[id] = model.recovery
    }
    const activityReader = createConditionalProjectJson<Activity>(scope, '/api/sessions/stages', parseSessionActivity, request)
    const activity = createLiveProjection<Activity>(pool, { base, topic: { kind: 'session-stages', projectId }, legacy: false, changed: receivedRestoredSnapshots, parse: parseSessionActivity, load: async signal => {
      overlay = new Map()
      return activityReader.load(signal)
    }, onRevoke() {
      activityReader.clear()
      overlay.clear()
      latestActivity = undefined
      unknownActivity.clear()
    }, reconcile(snapshot: Activity) {
      const result: Activity = {
        stages: Object.assign(Object.create(null), snapshot.stages),
        activeRequestIds: Object.assign(Object.create(null), snapshot.activeRequestIds),
        recoveries: Object.assign(Object.create(null), snapshot.recoveries),
      }
      for (const [id, model] of overlay) applyActivity(result, id, model)
      overlay.clear()
      latestActivity = result
      const ids = Object.keys(result.stages)
      if (!directory && sessions.state.loading) for (const id of ids) unknownActivity.add(id)
      else if (ids.some(id => !directory?.has(id))) sessions.invalidate()
      return projectActivity(result)
    } })
    const workReader = createSnapshotReader(
      (version, signal) => projectJson(scope, '/api/work?transport=snapshot-v1' + (version ? '&since=' + encodeURIComponent(version) : ''), { signal }, request),
      value => projectWorkLiveOverviewSchema.parse(value), unkeyedWork)
    const work = createSnapshot(signal => workReader.load(signal), delay, { version: () => workReader.version })
    const usage = { work: 0 }
    const observers = new Set<Partial<LiveObserver>>()
    function reset(reason: Parameters<LiveObserver['reset']>[0]) {
      for (const observer of observers) observer.reset?.(reason)
      if (reason === 'project-removed' || reason === 'project-restored') {
        // Legacy peers only deliver topology resets on the domain topic.
        // An ACK can publish snapshots before the domain reset. Removal cleared
        // both revisions, so any intervening snapshots already cover this gap.
        const restoring = topology === 'project-removed' && reason === 'project-restored'
        topology = reason
        if (!restoring || !sessions.hasSnapshot) sessions.reset(reason)
        if (!restoring || !activity.hasSnapshot) activity.reset(reason)
        if (!started) { receivedRestoredSnapshots(); return }
      } else if (reason !== 'subscription') {
        if (!sessions.hasSnapshot) sessions.reset()
        if (!activity.hasSnapshot) activity.reset()
      }
      gate.reset()
    }
    let started = false
    const gate = createInitialLiveSnapshot({ refresh() {
      started = true
      // Do not race an initial negotiated projection with domain readiness.
      // Legacy adapters with an already settled HTTP baseline still need the
      // domain's reset/reconnect recovery; live projections own theirs.
      if (!sessions.hasSnapshot && (sessions.state.value !== undefined || sessions.state.error)) sessions.reset()
      if (!activity.hasSnapshot && (activity.state.value !== undefined || activity.state.error)) activity.reset()
      if (usage.work) work.reset()
    } })
    const subscription = pool.client(base).subscribe({ kind: 'sessions', projectId }, {
      event: event => {
        for (const observer of observers) observer.event?.(event)
        // An applied WS snapshot is already authoritative, even before the
        // gate's ready Promise continuation runs. Do not lose later activity.
        if (!started && !activity.hasSnapshot) return
        if (affectsSessionSummary(event.payload)) {
          if (!sessions.hasSnapshot) sessions.invalidate()
        }
        const payload = event.payload
        const model = isRecord(payload) && payload.event === 'activity'
          && typeof payload.sessionId === 'string' && payload.sessionId.length > 0
          ? parseSessionActivityReadModel(payload.activity) : undefined
        if (model && isRecord(payload) && typeof payload.sessionId === 'string') {
          const id = payload.sessionId
          if (activity.state.loading) overlay.set(id, model)
          if (latestActivity) {
            applyActivity(latestActivity, id, model)
            activity.update(previous => projectActivity(latestActivity!, previous, id))
          } else if (!activity.state.loading) activity.invalidate()
          // Activity is not an existence directory. Recover unknown IDs through
          // summary, retaining the event until that independently arriving read.
          if (!directory && sessions.state.loading) unknownActivity.add(id)
          else if (!directory?.has(id)) sessions.invalidate()
        } else if (!isRecord(payload) || payload.event !== 'invalidate'
          || affectsSessionResource(payload, undefined, 'activity')) {
          // Model-less/malformed activity is an explicit recovery notice. A
          // complete replacement above remains the zero-reread fast path.
          if (isRecord(payload) && payload.event === 'activity' || !activity.hasSnapshot) activity.invalidate()
        }
        if (usage.work && (isRecord(event.payload) && event.payload.event === 'activity'
          || affectsSessionResource(event.payload, undefined, 'work')
          || affectsSessionResource(event.payload, undefined, 'activity'))) work.invalidate()
      },
      reset,
      reconnected: () => reset('reconnect'),
    })
    gate.attach(subscription)
    const gated = <T extends { read(): Promise<void> }>(snapshot: T) => ({ ...snapshot,
      async read() { await gate.getPromise(); await snapshot.read() },
    })
    return { sessions: gated(sessions), activity: gated(activity), ready: gate.getPromise, work, usage, observers, users: 0,
      dispose() { gate.dispose(); subscription.close(); sessions.dispose(); activity.dispose(); work.dispose(); observers.clear() },
    }
  }
  return {
    acquireCatalog(base: string) {
      if (disposed) throw new Error(t('Project live state has been disposed.'))
      const key = hostBase(base)
      let entry = catalogs.get(key)
      if (!entry) { entry = createCatalog(key); catalogs.set(key, entry) }
      const current = entry
      current.users++
      let released = false
      return {
        state: current.snapshot.state,
        read: () => current.snapshot.read(),
        refresh: () => released ? Promise.resolve() : current.snapshot.refresh(),
        release() {
          if (released) return
          released = true
          if (--current.users === 0) { current.dispose(); catalogs.delete(key) }
        },
      }
    },
    acquireProject(base: string, projectId: string, observer?: Partial<LiveObserver>, includeWork = false, summaryScope: 'full' | 'navigation' = 'navigation') {
      if (disposed) throw new Error(t('Project live state has been disposed.'))
      const host = hostBase(base)
      const key = JSON.stringify([host, projectId, summaryScope])
      let entry = projects.get(key)
      if (!entry) { entry = createProject(host, projectId, summaryScope); projects.set(key, entry) }
      const current = entry
      current.users++
      if (includeWork && current.usage.work++ === 0) void current.ready().then(() => { if (current.usage.work) void current.work.refresh() })
      if (observer) current.observers.add(observer)
      let released = false
      return {
        sessions: current.sessions, activity: current.activity, work: current.work,
        read: () => Promise.all([current.sessions.read(), current.activity.read()]).then(() => {}),
        refresh: () => released ? Promise.resolve() : Promise.all([
          current.sessions.refresh(), current.activity.refresh(), ...(includeWork ? [current.work.refresh()] : []),
        ]).then(() => {}),
        release() {
          if (released) return
          released = true
          if (observer) current.observers.delete(observer)
          if (includeWork && --current.usage.work === 0) current.work.pause()
          if (--current.users === 0) { current.dispose(); projects.delete(key) }
        },
      }
    },
    dispose() {
      disposed = true
      for (const entry of catalogs.values()) entry.dispose()
      for (const entry of projects.values()) entry.dispose()
      catalogs.clear()
      projects.clear()
    },
  }
}

export type ProjectLiveState = ReturnType<typeof createProjectLiveState>
export type ProjectLiveLease = ReturnType<ProjectLiveState['acquireProject']>
