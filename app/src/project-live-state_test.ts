import { socketFixture } from './live-socket-test-helper.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createProjectLiveState, createSnapshot } from './project-live-state.ts'
import { createLiveClient, type LiveObserver } from './live-client.ts'
import { realtimeTopicKey, type RealtimeTopic } from '../../src/realtime/protocol.ts'

const flush = () => new Promise<void>(resolve => setImmediate(resolve))
function fixture(t: TestContext, manualReady = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const observers = new Map<string, LiveObserver>()
  const ready = new Map<string, () => void>()
  const requests: Array<{ path: string; url: URL; signal: AbortSignal; headers: Headers; finish: (value: unknown, status?: number, etag?: string) => void }> = []
  const store = createProjectLiveState({ client: () => ({
    subscribe(topic, observer) {
      const key = realtimeTopicKey(topic)
      assert.equal(observers.has(key), false, 'one subscription per shared resource')
      observers.set(key, observer)
      queueMicrotask(() => { if (observers.get(key) === observer) observer.reset('subscription') })
      const promise = new Promise<void>(resolve => { ready.set(key, resolve); if (!manualReady) resolve() })
      return { ready: () => promise, close() { observers.delete(key) } }
    },
  }) }, {
    request: async (url, init) => {
      assert.equal(new URL(String(url)).pathname.endsWith('/sessions/graph'), false, 'ordinary live consumers never request a physical graph')
      return new Promise(resolve => requests.push({
      path: new URL(String(url)).pathname, url: new URL(String(url)), signal: init!.signal!, headers: new Headers(init?.headers),
      finish: (value, status = 200, etag) => resolve(status === 304 ? new Response(null, { status })
        : Response.json(value, { status, headers: etag ? { ETag: etag } : undefined })),
    }))
    },
  })
  t.after(() => store.dispose())
  async function tick() { await flush(); t.mock.timers.tick(50); await flush() }
  function event(topic: RealtimeTopic, payload: unknown = { event: 'invalidate' }) {
    observers.get(realtimeTopicKey(topic))!.event({ type: 'event', cursor: 'fixture:1', topic, payload })
  }
  return { store, observers, requests, tick, event, ready }
}
const graph = (name: string) => ({ sessions: [{ sessionId: 'web:one', title: name }], nodes: [] })
const emptyWork = { items: [], sessions: [], requests: [], effects: [] }

test('workbench overview shares one live reader and stops reading when the surface is hidden', async t => {
  const f = fixture(t)
  const sidebar = f.store.acquireProject('http://fixture', 'a')
  const first = f.store.acquireProject('http://fixture', 'a', undefined, true)
  const second = f.store.acquireProject('http://fixture', 'a', undefined, true)
  await f.tick()
  assert.equal(f.requests.length, 3)
  const work = f.requests.find(request => request.path.endsWith('/work'))!
  work.finish(emptyWork)
  f.requests.find(request => request.path.endsWith('/summary'))!.finish(graph('One'))
  f.requests.find(request => request.path.endsWith('/stages'))!.finish({ activity: {} })
  await flush()
  assert.equal(first.work.state.value, second.work.state.value)
  assert.equal(f.observers.size, 3)
  first.release(); second.release()
  f.event({ kind: 'sessions', projectId: 'a' })
  await f.tick()
  assert.equal(f.requests.filter(request => request.path.endsWith('/work')).length, 1)
  const reopened = f.store.acquireProject('http://fixture', 'a', undefined, true)
  await f.tick()
  assert.equal(f.requests.filter(request => request.path.endsWith('/work')).length, 2)
  const pending = f.requests.at(-1)!
  reopened.release()
  assert.equal(pending.signal.aborted, true, 'Hidden workbench reads are aborted without stopping shared sidebar state')
  sidebar.release()
})

test('chat, sidebar and sound consumers share snapshots and produce zero idle HTTP reads', async t => {
  const f = fixture(t)
  const catalogs = [f.store.acquireCatalog('http://fixture'), f.store.acquireCatalog('http://fixture/projects/a')]
  const leases = [
    f.store.acquireProject('http://fixture', 'a'),
    f.store.acquireProject('http://fixture/projects/a/', 'a'),
    f.store.acquireProject('http://fixture', 'a'),
  ]
  await f.tick()
  assert.equal(f.requests.length, 3)
  assert.equal(f.observers.size, 4)
  f.requests.find(r => r.path.endsWith('/projects'))!.finish({ projects: [{ id: 'a', name: 'A', createdAt: '' }] })
  f.requests.find(r => r.path.endsWith('/summary'))!.finish(graph('One'))
  f.requests.find(r => r.path.endsWith('/stages'))!.finish({ activity: { 'web:one': { stage: 'idle' } } })
  await flush()
  assert.equal(leases[0].sessions.state.value, leases[1].sessions.state.value)
  assert.equal(catalogs[0].state.value, catalogs[1].state.value)
  t.mock.timers.tick(5 * 60_000)
  await flush()
  assert.equal(f.requests.length, 3, 'Five idle minutes cause no graph, stages or projects polling')

  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'activity', sessionId: 'web:one' })
  await f.tick()
  assert.equal(f.requests.length, 4)
  assert.ok(f.requests[3].path.endsWith('/stages'), 'phase changes do not reread the graph')
  f.requests[3].finish({ activity: { 'web:one': { stage: 'tool', activeRequestId: 'request-2' } } })
  await flush()
  assert.equal(leases[2].activity.state.value?.activeRequestIds['web:one'], 'request-2')
  leases[0].release()
  leases[1].release()
  assert.equal(f.observers.size, 4, 'sound monitoring remains when panes close')
  leases[2].release()
  for (const catalog of catalogs) catalog.release()
  assert.equal(f.observers.size, 0)
})

test('bursts coalesce and changes during a read get one serialized follow-up', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish(graph('Before'))
  f.requests[1].finish({ activity: {} })
  await flush()
  for (let i = 0; i < 50; i++) f.event({ kind: 'sessions', projectId: 'a' })
  await f.tick()
  assert.equal(f.requests.length, 4)
  for (let i = 0; i < 50; i++) f.event({ kind: 'sessions', projectId: 'a' })
  await f.tick()
  assert.equal(f.requests.length, 4)
  f.requests[2].finish(graph('During'))
  f.requests[3].finish({ activity: { 'web:one': { stage: 'llm' } } })
  await f.tick()
  assert.equal(f.requests.length, 6)
  const followup = f.requests.slice(4)
  followup.find(request => request.path.endsWith('/summary'))!.finish(graph('After'))
  followup.find(request => request.path.endsWith('/stages'))!.finish({ activity: { 'web:one': { stage: 'idle' } } })
  await lease.sessions.read()
  assert.equal(lease.sessions.state.value?.[0].label, 'After')
})

test('reset aborts old snapshots, project scopes stay separate, and failures remain retryable', async t => {
  const f = fixture(t)
  const a = f.store.acquireProject('http://fixture', 'a')
  const b = f.store.acquireProject('http://fixture', 'b')
  await f.tick()
  f.observers.get(realtimeTopicKey({ kind: 'sessions', projectId: 'a' }))!.reset('epoch')
  assert.equal(f.requests[0].signal.aborted, true)
  assert.equal(f.requests[1].signal.aborted, true)
  await f.tick()
  f.requests[0].finish(graph('Stale A'))
  f.requests[1].finish({ activity: { 'web:one': { stage: 'tool' } } })
  f.requests[2].finish(graph('B'))
  f.requests[3].finish({ activity: { 'web:one': { stage: 'waiting', waitingForCall: true } } })
  f.requests[4].finish({}, 503)
  f.requests[5].finish({ activity: { 'web:one': { stage: 'invalid' } } })
  await flush()
  assert.equal(a.sessions.state.value, undefined)
  assert.match(a.sessions.state.error, /503/)
  assert.match(a.activity.state.error, /activity/)
  assert.equal(b.sessions.state.value?.[0].label, 'B')
  assert.equal(b.activity.state.value?.stages['web:one'], 'waiting-for-call')
  const retry = a.refresh()
  await f.tick()
  f.requests[6].finish(graph('Recovered'))
  f.requests[7].finish({ activity: { 'web:one': { stage: 'idle', recovery: { id: 'turn', reason: 'stopped' } } } })
  await retry
  assert.equal(a.sessions.state.error, '')
  assert.equal(a.activity.state.value?.recoveries['web:one'].id, 'turn')
  f.event({ kind: 'sessions', projectId: 'a' })
  await f.tick()
  a.release()
  assert.equal(f.requests[8].signal.aborted, true)
  f.requests[8].finish(graph('Disposed'))
  f.requests[9].finish({ activity: {} })
  await flush()
  assert.equal(a.sessions.state.value, undefined, 'last release clears protected state; late replies cannot restore it')
  assert.equal(a.sessions.state.status, 'disposed')
})

test('project creation and rename notifications refresh the shared catalog without polling', async t => {
  const f = fixture(t)
  const catalog = f.store.acquireCatalog('http://fixture')
  await f.tick()
  f.requests[0].finish({ projects: [] })
  await flush()
  f.event({ kind: 'projects' })
  await f.tick()
  f.requests[1].finish({ projects: [{ id: 'new', name: 'Created', createdAt: '' }] })
  await flush()
  assert.equal(catalog.state.value?.[0].name, 'Created')
  f.event({ kind: 'projects' })
  await f.tick()
  f.requests[2].finish({ projects: [{ id: 'new', name: 'Renamed', createdAt: '' }] })
  await flush()
  assert.equal(catalog.state.value?.[0].name, 'Renamed')
})

test('reconnection retries failed snapshots even when replay has no new invalidations', async t => {
  const f = fixture(t)
  let resets = 0
  const catalog = f.store.acquireCatalog('http://fixture')
  const lease = f.store.acquireProject('http://fixture', 'a', { reset: () => { resets++ } })
  await f.tick()
  for (const request of f.requests) request.finish({}, 503)
  await flush()
  assert.ok(catalog.state.error)
  assert.ok(lease.sessions.state.error)
  const previousResets = resets
  for (const observer of f.observers.values()) observer.reconnected?.()
  await f.tick()
  assert.equal(resets, previousResets + 1)
  assert.equal(f.requests.length, 6)
  f.requests.slice(3).find(r => r.path.endsWith('/projects'))!.finish({ projects: [{ id: 'a', name: 'A', createdAt: '' }] })
  f.requests.slice(3).find(r => r.path.endsWith('/summary'))!.finish(graph('Recovered'))
  f.requests.slice(3).find(r => r.path.endsWith('/stages'))!.finish({ activity: { 'web:one': { stage: 'idle' } } })
  await lease.activity.read()
  assert.equal(catalog.state.error, '')
  assert.equal(lease.sessions.state.error, '')
  assert.equal(lease.activity.state.error, '')
  assert.equal(lease.sessions.state.value?.[0].label, 'Recovered')
})


test('project initialization waits for ready; activation reuses shared applied graph/activity without a trailing read', async t => {
  const f = fixture(t, true)
  const first = f.store.acquireProject('http://fixture', 'a')
  const reading = first.read()
  assert.equal(first.sessions.state.loading, true)
  assert.equal(first.activity.state.loading, true)
  await f.tick()
  assert.equal(f.requests.length, 0)
  f.ready.get(realtimeTopicKey({ kind: 'sessions', projectId: 'a' }))!()
  f.ready.get(realtimeTopicKey({ kind: 'session-summary', projectId: 'a', scope: 'navigation' }))!()
  f.ready.get(realtimeTopicKey({ kind: 'session-stages', projectId: 'a' }))!()
  await f.tick()
  assert.equal(f.requests.length, 2)
  f.requests[0].finish(graph('Initial'))
  f.requests[1].finish({ activity: { 'web:one': { stage: 'idle' } } })
  await reading
  const activated = f.store.acquireProject('http://fixture', 'a')
  await activated.read()
  await f.tick()
  t.mock.timers.tick(1000); await flush()
  assert.equal(f.requests.length, 2)
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'activity', sessionId: 'web:one' })
  await f.tick()
  assert.equal(f.requests.length, 3)
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'activity', sessionId: 'web:one' })
  f.requests[2].finish({ activity: { 'web:one': { stage: 'tool' } } })
  await f.tick()
  assert.equal(f.requests.length, 4, 'real inflight invalidations are not swallowed')
  f.requests[3].finish({ activity: { 'web:one': { stage: 'idle' } } })
  await flush()
  first.release(); activated.release()
  assert.equal(f.observers.size, 0)
})

test('fallback snapshot is repaired on late ready, and released scopes never read', async t => {
  const f = fixture(t, true)
  const a = f.store.acquireProject('http://fixture', 'a')
  const b = f.store.acquireProject('http://fixture', 'b')
  b.release()
  await flush()
  // The domain readiness gate requests recovery before the projection deadline.
  t.mock.timers.tick(750); await flush()
  t.mock.timers.tick(10_000); await flush(); await f.tick()
  assert.equal(f.requests.length, 2)
  f.requests[0].finish(graph('Fallback'))
  f.requests[1].finish({ activity: {} })
  await flush()
  f.ready.get(realtimeTopicKey({ kind: 'sessions', projectId: 'a' }))!()
  f.ready.get(realtimeTopicKey({ kind: 'sessions', projectId: 'b' }))!()
  f.ready.get(realtimeTopicKey({ kind: 'session-summary', projectId: 'a', scope: 'navigation' }))!()
  f.ready.get(realtimeTopicKey({ kind: 'session-stages', projectId: 'a' }))!()
  await f.tick()
  assert.equal(f.requests.length, 4)
  assert.ok(f.requests.every(request => request.path.includes('/projects/a/')))
  a.release()
  assert.ok(f.requests.slice(2).every(request => request.signal.aborted))
})


test('gated initial loading has no early HTTP and dispose settles readers', async t => {
  const f = fixture(t, true)
  const catalog = f.store.acquireCatalog('http://fixture')
  const project = f.store.acquireProject('http://fixture', 'a')
  const readers = [catalog.read(), project.sessions.read(), project.activity.read()]
  assert.equal(catalog.state.loading, true)
  assert.equal(project.sessions.state.loading, true)
  assert.equal(project.activity.state.loading, true)
  await f.tick()
  assert.equal(f.requests.length, 0)
  catalog.release(); project.release()
  await Promise.all(readers)
  assert.equal(catalog.state.loading, false)
  assert.equal(project.sessions.state.loading, false)
  assert.equal(project.activity.state.loading, false)
  t.mock.timers.tick(1000); await flush()
  assert.equal(f.requests.length, 0)
})

test('snapshot initialLoading is opt-in and external-gate disposal settles a direct waiter', async () => {
  let requests = 0
  const load = async () => { requests++; return 'value' }
  const ordinary = createSnapshot(load, 0)
  assert.equal(ordinary.state.loading, false)
  await ordinary.read()
  assert.equal(requests, 1)
  ordinary.dispose()
  const gated = createSnapshot(load, 0, { initialLoading: true })
  const waiting = gated.read()
  assert.equal(gated.state.loading, true)
  assert.equal(requests, 1)
  gated.dispose()
  await waiting
  assert.equal(gated.state.loading, false)
})


test('history hints do not refresh Work overview; actual activity and Work changes still do', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a', undefined, true)
  await f.tick()
  for (const request of f.requests) request.finish(request.path.endsWith('/work') ? emptyWork : request.path.endsWith('/summary') ? graph('One') : { activity: {} })
  await flush()
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one', changes: ['history'] })
  await f.tick()
  assert.equal(f.requests.filter(request => request.path.endsWith('/work')).length, 1)
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'activity', sessionId: 'web:one' })
  await f.tick()
  assert.equal(f.requests.filter(request => request.path.endsWith('/work')).length, 2, 'overview retains live execution activity')
  lease.release()
})


test('scoped session events use summary reads through the shared store and reconnect revalidates the logical inventory', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  const node = { physicalId: 'physical-one', logicalId: 'web:one', parentPhysicalId: null }
  f.requests[0].finish({ ...graph('Before'), nodes: [node] })
  f.requests[1].finish({ activity: {} })
  await lease.sessions.read()
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one', changes: ['history'] })
  await f.tick()
  assert.equal(f.requests.length, 2, 'message/tool history does not reread navigation or activity')
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one', changes: ['metadata'] })
  await f.tick()
  const summary = f.requests.slice(2).find(request => request.path.endsWith('/summary'))!
  assert.equal(summary.url.searchParams.has('sessionIds'), false)
  summary.finish({ ...graph('After'), nodes: [node], partial: true, sessionIds: ['web:one'] })
  assert.equal(f.requests.filter(request => request.path.endsWith('/stages')).length, 1, 'pure history does not reread activity')
  await lease.sessions.read()
  assert.equal(lease.sessions.state.value?.[0].title, 'After')
  f.observers.get(realtimeTopicKey({ kind: 'sessions', projectId: 'a' }))!.reconnected()
  await f.tick()
  const recovery = f.requests.slice(3).find(request => request.path.endsWith('/summary'))!
  assert.equal(recovery.url.searchParams.has('sessionIds'), false)
  lease.release()
})


test('history persistence does not reread stages; admission, completion and legacy events retain activity reads', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish(graph('Before')); f.requests[1].finish({ activity: {} })
  await lease.sessions.read()
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one', changes: ['history'] })
  await f.tick()
  assert.equal(f.requests.filter(request => request.path.endsWith('/stages')).length, 1)
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one', changes: ['history', 'activity'] })
  await f.tick()
  const activity = f.requests.filter(request => request.path.endsWith('/stages'))
  assert.equal(activity.length, 2)
  activity[1].finish({ activity: { 'web:one': { stage: 'llm', activeRequestId: 'turn' } } })
  await lease.activity.read()
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one' })
  await f.tick()
  assert.equal(f.requests.filter(request => request.path.endsWith('/stages')).length, 3)
  lease.release()
})


test('metadata-only invalidations update the graph without rereading activity or work', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a', undefined, true)
  await f.tick()
  f.requests.find(r => r.path.endsWith('/summary'))!.finish(graph('Before'))
  f.requests.find(r => r.path.endsWith('/stages'))!.finish({ activity: {} })
  f.requests.find(r => r.path.endsWith('/work'))!.finish(emptyWork)
  await flush()
  f.event({ kind: 'sessions', projectId: 'a' }, {
    event: 'invalidate', sessionId: 'web:one', changes: ['metadata'],
  })
  await f.tick()
  assert.equal(f.requests.length, 4)
  assert.ok(f.requests[3].path.endsWith('/summary'))
  f.requests[3].finish(graph('Renamed'))
  await flush()
  assert.equal(lease.sessions.state.value?.[0].label, 'Renamed')
  assert.equal(f.requests.filter(r => r.path.endsWith('/stages')).length, 1)
  assert.equal(f.requests.filter(r => r.path.endsWith('/work')).length, 1)
})

test('real live topic changes reuse project snapshots; transport recovery still refreshes them', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wire = socketFixture()
  const requests: string[] = []
  const client = createLiveClient('http://fixture', {
    ...wire.options,
    heartbeatTimeoutMs: 60_000,
  })
  const store = createProjectLiveState({ client: () => client }, {
    request: async url => {
      const path = new URL(String(url)).pathname
      requests.push(path)
      return Response.json(path.endsWith('/summary') ? graph('One') : { activity: {} })
    },
  })
  t.after(() => { store.dispose(); client.dispose() })
  const lease = store.acquireProject('http://fixture', 'a')
  async function ready() {
    t.mock.timers.tick(0)
    const socket = await wire.open()
    socket.ack()
    await flush()
    t.mock.timers.tick(50)
    await flush()
  }
  await ready()
  t.mock.timers.tick(750); await flush(); t.mock.timers.tick(50); await flush()
  await lease.read()
  assert.equal(requests.length, 2)
  const chat = client.subscribe({ kind: 'chat', projectId: 'a', sessionId: 'web:one' }, {
    event() {}, reset() {},
  })
  await ready()
  assert.equal(wire.sockets.length, 1)
  assert.equal(requests.length, 2, 'adding a chat topic does not reset existing project snapshots')
  chat.close()
  t.mock.timers.tick(0)
  await ready()
  assert.equal(requests.length, 2, 'topic removal does not refresh project snapshots')
  wire.sockets[0].disconnect()
  t.mock.timers.tick(500)
  await ready()
  assert.equal(requests.length, 4, 'actual transport recovery repairs snapshots even without replay events')
})

const model = (stage: 'llm' | 'tool' | 'idle' | 'waiting' | 'rate-limit' | 'inactive', extra = {}) =>
  ({ stage, waitingForCall: false, activeRequestId: null, recovery: null, ...extra })
const activityTopic = { kind: 'sessions', projectId: 'a' } as const

test('authoritative tool start/end replaces all activity fields locally with no stages HTTP', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  const other = f.store.acquireProject('http://fixture', 'b')
  await f.tick()
  f.requests[0].finish(graph('A'))
  f.requests[1].finish({ activity: { 'web:one': { stage: 'llm', activeRequestId: 'old' } } })
  f.requests[2].finish(graph('B'))
  f.requests[3].finish({ activity: { 'web:one': { stage: 'idle' } } })
  await flush()
  const send = (activity: unknown) => f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity })
  send(model('tool', { activeRequestId: 'new' }))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'tool')
  assert.equal(lease.activity.state.value?.activeRequestIds['web:one'], 'new')
  send(model('waiting', { waitingForCall: true, recovery: { id: 'turn', reason: 'stopped', pendingToolCalls: 2 } }))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'waiting-for-call')
  assert.equal(lease.activity.state.value?.activeRequestIds['web:one'], undefined)
  assert.equal(lease.activity.state.value?.recoveries['web:one'].pendingToolCalls, 2)
  send(model('waiting'))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'waiting')
  assert.deepEqual(lease.activity.state.value?.recoveries, {})
  for (const stage of ['rate-limit', 'llm', 'tool', 'idle', 'inactive'] as const) {
    send(model(stage))
    assert.equal(lease.activity.state.value?.stages['web:one'], stage)
  }
  await f.tick()
  assert.equal(f.requests.length, 4, 'tool transitions never schedule full stages reads')
  assert.equal(other.activity.state.value?.stages['web:one'], 'idle', 'Project isolation')
})

test('validated events beat initial and refresh responses captured before later transitions', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('tool', { activeRequestId: 'current' }) })
  f.requests[0].finish(graph('A'))
  f.requests[1].finish({ activity: { 'web:one': { stage: 'llm' } } })
  await flush()
  assert.equal(lease.activity.state.value?.stages['web:one'], 'tool')
  assert.equal(lease.activity.state.value?.activeRequestIds['web:one'], 'current')
  const refresh = lease.activity.refresh()
  await f.tick()
  f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('idle') })
  f.requests[2].finish({ activity: { 'web:one': { stage: 'tool', activeRequestId: 'stale', recovery: { id: 'old', reason: 'stopped' } } } })
  await refresh
  assert.deepEqual(lease.activity.state.value, { stages: { 'web:one': 'idle' }, activeRequestIds: {}, recoveries: {} })
  await f.tick()
  assert.equal(f.requests.length, 3)
})

test('legacy, malformed and unknown-session activity recover with HTTP; deletes are not resurrected', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish(graph('A'))
  f.requests[1].finish({ activity: { 'web:one': { stage: 'idle' } } })
  await flush()
  for (const activity of [undefined, {}, model('tool', { recovery: { id: 'bad' } }),
    model('waiting', { waitingForCall: 'yes' }), model('tool', { activeRequestId: 42 })]) {
    const before = f.requests.length
    f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity })
    await f.tick()
    assert.equal(f.requests.length, before + 1)
    f.requests.at(-1)!.finish({ activity: { 'web:one': { stage: 'idle' } } })
    await flush()
  }
  f.event(activityTopic, { event: 'activity', sessionId: 'web:new', activity: model('tool') })
  await f.tick()
  f.requests.at(-1)!.finish({ sessions: [{ sessionId: 'web:one' }, { sessionId: 'web:new' }] })
  await flush()
  assert.equal(lease.activity.state.value?.stages['web:new'], 'tool')
  f.event(activityTopic, { event: 'invalidate', sessionId: 'web:new' })
  await f.tick()
  f.event(activityTopic, { event: 'activity', sessionId: 'web:new', activity: model('llm') })
  f.requests.filter(r => r.path.endsWith('/stages')).at(-1)!.finish({ activity: { 'web:one': { stage: 'idle' } } })
  f.requests.filter(r => r.path.endsWith('/summary')).at(-1)!.finish(graph('A'))
  await flush()
  assert.equal(lease.activity.state.value?.stages['web:new'], undefined, 'late activity cannot resurrect a removed session')
})

test('reset and reconnect recover authoritative activity after local replacements', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish(graph('A'))
  f.requests[1].finish({ activity: { 'web:one': { stage: 'idle' } } })
  await flush()
  for (const recover of [() => f.observers.get(realtimeTopicKey(activityTopic))!.reset('epoch'),
    () => f.observers.get(realtimeTopicKey(activityTopic))!.reconnected()]) {
    f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('tool') })
    recover()
    await f.tick()
    f.requests.at(-2)!.finish(graph('A'))
    f.requests.at(-1)!.finish({ activity: { 'web:one': { stage: 'idle' } } })
    await flush()
    assert.equal(lease.activity.state.value?.stages['web:one'], 'idle')
  }
  assert.equal(f.requests.length, 6)
})

test('new-session activity racing the initial inventory requests full recovery when absent', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.event(activityTopic, { event: 'activity', sessionId: 'web:new', activity: model('tool') })
  f.requests[0].finish(graph('A'))
  f.requests[1].finish({ activity: { 'web:one': { stage: 'idle' } } })
  await f.tick()
  assert.equal(f.requests.length, 3)
  f.requests[2].finish({ sessions: [{ sessionId: 'web:one' }, { sessionId: 'web:new' }] })
  await flush()
  assert.equal(lease.activity.state.value?.stages['web:new'], 'tool')
})

test('live activity after failed initial HTTP retries inventory instead of inventing it', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish(graph('A'))
  f.requests[1].finish({}, 503)
  await flush()
  assert.equal(lease.activity.state.value, undefined)
  f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('tool') })
  assert.equal(lease.activity.state.value, undefined)
  await f.tick()
  assert.equal(f.requests.length, 3)
  f.requests[2].finish({ activity: { 'web:one': { stage: 'idle' } } })
  await flush()
  assert.equal(lease.activity.state.value?.stages['web:one'], 'idle', 'GET started after event and remains authoritative')
  assert.equal(lease.activity.state.error, '')
})


test('shared recovery inventory remains single-owner when chat readiness reads again', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests.find(r => r.path.endsWith('/summary'))!.finish(graph('One'))
  f.requests.find(r => r.path.endsWith('/stages'))!.finish({ activity: {} })
  await flush()
  f.observers.get(realtimeTopicKey({ kind: 'sessions', projectId: 'a' }))!.reconnected!()
  const chatRead = lease.activity.read()
  await f.tick()
  assert.equal(f.requests.filter(r => r.path.endsWith('/stages')).length, 2)
  assert.equal(lease.activity.state.readReason, 'projection-reset')
  f.requests.filter(r => r.path.endsWith('/stages')).at(-1)!.finish({ activity: {} })
  f.requests.filter(r => r.path.endsWith('/summary')).at(-1)!.finish(graph('One'))
  await chatRead
  await f.tick()
  assert.equal(f.requests.filter(r => r.path.endsWith('/stages')).length, 2)
  lease.release()
})


test('304 activity revalidation preserves newer in-flight live overlays and clears old request IDs', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish(graph('A'), 200, '"graph-a"')
  f.requests[1].finish({ activity: { 'web:one': { stage: 'llm', activeRequestId: 'old' } } }, 200, '"activity-a"')
  await lease.read()
  const refresh = lease.activity.refresh()
  await f.tick()
  const pending = f.requests.at(-1)!
  assert.equal(pending.headers.get('If-None-Match'), '"activity-a"')
  f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('idle') })
  pending.finish(undefined, 304)
  await refresh
  assert.deepEqual(lease.activity.state.value, { stages: { 'web:one': 'idle' }, activeRequestIds: {}, recoveries: {} })
  // The overlay must not mutate the cached HTTP representation: a later 304
  // without a newer event validates the original authoritative HTTP body.
  const next = lease.activity.refresh()
  await f.tick()
  f.requests.at(-1)!.finish(undefined, 304)
  await next
  assert.equal(lease.activity.state.value?.stages['web:one'], 'llm')
  assert.equal(lease.activity.state.value?.activeRequestIds['web:one'], 'old')
})


test('scoped legacy ended notifications revalidate logical summaries through the shared reader', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  const initial = { sessions: [{ sessionId: 'web:one', title: 'Worker' }],
    nodes: [{ physicalId: 'physical-one', logicalId: 'web:one', parentPhysicalId: null }] }
  await f.tick()
  f.requests.find(r => r.path.endsWith('/summary'))!.finish(initial)
  f.requests.find(r => r.path.endsWith('/stages'))!.finish({ activity: {} })
  await flush()
  // session.ended currently publishes this unhinted payload. It must not be
  // treated as a topology change just because it has no resource hints.
  for (let i = 0; i < 10; i++) f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one' })
  await f.tick()
  let graphs = f.requests.filter(r => r.path.endsWith('/summary'))
  assert.equal(graphs.length, 2)
  assert.equal(graphs[1].url.searchParams.has('sessionIds'), false)
  graphs[1].finish({ ...initial, partial: true, sessionIds: ['web:one'],
    sessions: [{ ...initial.sessions[0], executionStatus: 'completed' }] })
  f.requests.filter(r => r.path.endsWith('/stages')).at(-1)!.finish({ activity: {} })
  await flush()
  assert.equal(lease.sessions.state.value?.[0].executionStatus, 'completed')
  // A real segment transition arriving via the same publisher must recover.
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'invalidate', sessionId: 'web:one' })
  await f.tick()
  graphs = f.requests.filter(r => r.path.endsWith('/summary'))
  graphs.at(-1)!.finish({ ...initial, partial: true, sessionIds: ['web:one'],
    nodes: [{ ...initial.nodes[0], physicalId: 'next-segment' }] })
  await flush()
  graphs = f.requests.filter(r => r.path.endsWith('/summary'))
  assert.equal(graphs.at(-1)!.url.searchParams.has('sessionIds'), false)
  graphs.at(-1)!.finish(initial)
  f.requests.filter(r => r.path.endsWith('/stages')).at(-1)!.finish({ activity: {} })
  await flush()
})


test('provider failures stay visible across HTTP and live updates, and clear on a new turn', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  const recovery = { id: 'failed-turn', reason: 'failed', providerFailure: 'request' }
  f.requests[0].finish(graph('One'))
  f.requests[1].finish({ activity: { 'web:one': { recovery: recovery } } })
  await flush()
  assert.equal(lease.activity.state.value?.stages['web:one'], 'failed')
  const send = (activity: unknown) => f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity })
  send(model('idle', { recovery }))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'failed')
  send(model('inactive', { recovery }))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'failed')
  send(model('llm', { activeRequestId: 'next-turn' }))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'llm')
  assert.deepEqual(lease.activity.state.value?.recoveries, {})
  send(model('idle'))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'idle')
  send(model('inactive', { recovery: { id: 'stop', reason: 'stopped' } }))
  assert.equal(lease.activity.state.value?.stages['web:one'], 'inactive')
  lease.release()
})

for (const activityFirst of [true, false]) test(`sparse initial snapshots join the summary directory in either HTTP order (activity first=${activityFirst})`, async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  const summary = f.requests.find(r => r.path.endsWith('/summary'))!
  const activity = f.requests.find(r => r.path.endsWith('/stages'))!
  const directory = { sessions: [{ sessionId: 'web:one' }, { sessionId: 'web:idle' }] }
  if (activityFirst) { activity.finish({ activity: { 'web:idle': { stage: 'idle' } } }); await flush() }
  else { summary.finish(directory); await flush() }
  f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('tool', { activeRequestId: 'turn' }) })
  if (activityFirst) summary.finish(directory)
  else activity.finish({ activity: { 'web:idle': { stage: 'idle' } } })
  await lease.read()
  assert.deepEqual(lease.activity.state.value?.stages, { 'web:one': 'tool', 'web:idle': 'idle' })
  assert.equal(lease.activity.state.value?.activeRequestIds['web:one'], 'turn')
  await f.tick()
  assert.equal(f.requests.length, 2, 'an omitted but catalogued session is not unknown')
  // Full replacement: an absent entry clears old busy/request/recovery state.
  const refresh = lease.activity.refresh()
  await f.tick()
  f.requests.at(-1)!.finish({ activity: {} })
  await refresh
  assert.deepEqual(lease.activity.state.value, { stages: { 'web:one': 'inactive', 'web:idle': 'inactive' }, activeRequestIds: {}, recoveries: {} })
  f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('tool') })
  const failed = lease.activity.refresh()
  await f.tick()
  f.requests.at(-1)!.finish({}, 503)
  await failed
  assert.ok(lease.activity.state.error)
  assert.equal(lease.activity.state.value?.stages['web:one'], 'tool', 'failed refresh cannot masquerade as inactive')
})

test('summary-only insertion and deletion change existence even when sparse activity remains empty', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish(graph('A'))
  f.requests[1].finish({ activity: {} })
  await lease.read()
  assert.deepEqual(lease.activity.state.value?.stages, { 'web:one': 'inactive' })
  for (const sessions of [[{ sessionId: 'web:new' }], []]) {
    const refresh = lease.sessions.refresh()
    await f.tick()
    f.requests.at(-1)!.finish({ sessions })
    await refresh
    assert.deepEqual(Object.keys(lease.activity.state.value!.stages), sessions.map(s => s.sessionId))
  }
  assert.equal(f.requests.filter(r => r.path.endsWith('/stages')).length, 1)
})

for (const activityFirst of [true, false]) test(`HTTP-discovered activity repairs an older summary once (activity first=${activityFirst})`, async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  if (activityFirst) { f.requests[1].finish({ activity: { 'web:new': { stage: 'tool' } } }); await flush() }
  f.requests[0].finish(graph('Older directory'))
  await flush()
  if (!activityFirst) f.requests[1].finish({ activity: { 'web:new': { stage: 'tool' } } })
  await f.tick()
  assert.equal(f.requests.length, 3)
  assert.ok(f.requests[2].path.endsWith('/summary'))
  assert.equal(lease.activity.state.value?.stages['web:new'], undefined)
  f.requests[2].finish({ sessions: [{ sessionId: 'web:one' }, { sessionId: 'web:new' }] })
  await lease.read()
  assert.equal(lease.activity.state.value?.stages['web:new'], 'tool')
  await f.tick()
  assert.equal(f.requests.length, 3)
})

test('failed initial directory stays unknown and a later activity event retries its own summary', async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  await f.tick()
  f.requests[0].finish({}, 503)
  f.requests[1].finish({ activity: {} })
  await lease.read()
  assert.equal(lease.activity.state.value?.stages['web:one'], undefined)
  assert.ok(lease.sessions.state.error)
  f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity: model('tool') })
  await f.tick()
  assert.ok(f.requests[2].path.endsWith('/summary'))
  f.requests[2].finish(graph('Recovered'))
  await lease.read()
  assert.equal(lease.activity.state.value?.stages['web:one'], 'tool')
  assert.equal(lease.sessions.state.error, '')
})


test('Work live reader requests compact initial state then keyed deltas across invalidation and reconnect', async t => {
  const { createSnapshotResponder } = await import('../../src/shared/snapshot-server.ts')
  const { keyedWork } = await import('../../src/shared/snapshot-wire.ts')
  const f = fixture(t), respond = createSnapshotResponder()
  const lease = f.store.acquireProject('http://fixture', 'a', undefined, true)
  const value = { ...emptyWork, sessions: [{ sessionId: 'web:one', title: 'One', assignable: true, topicSequence: 1 }] }
  await f.tick()
  const initial = f.requests.find(request => request.path.endsWith('/work'))!
  assert.equal(initial.url.searchParams.get('transport'), 'snapshot-v1')
  const snapshot = respond(keyedWork(value))
  initial.finish(snapshot)
  f.requests.find(request => request.path.endsWith('/summary'))!.finish(graph('One'))
  f.requests.find(request => request.path.endsWith('/stages'))!.finish({ activity: {} })
  await flush()
  assert.equal(lease.work.state.value?.sessions[0]?.topicSequence, 1)
  value.sessions[0]!.topicSequence = 2
  f.event({ kind: 'sessions', projectId: 'a' }, { event: 'activity', sessionId: 'web:one' })
  await f.tick()
  const refresh = f.requests.filter(request => request.path.endsWith('/work')).at(-1)!
  assert.equal(refresh.url.searchParams.get('since'), snapshot.version)
  const delta = respond(keyedWork(value), snapshot.version)
  refresh.finish(delta)
  await flush()
  assert.equal(lease.work.state.value?.sessions[0]?.topicSequence, 2)
  value.sessions = []
  f.observers.get(realtimeTopicKey({ kind: 'sessions', projectId: 'a' }))!.reconnected()
  await f.tick()
  const recovery = f.requests.filter(request => request.path.endsWith('/work')).at(-1)!
  assert.equal(recovery.url.searchParams.get('since'), delta.version)
  recovery.finish(respond(keyedWork(value), delta.version))
  await flush()
  assert.deepEqual(lease.work.state.value?.sessions, [])
  lease.release()
})


function pushedActivityFixture(t: TestContext) {
  const observers = new Map<string, LiveObserver>()
  const ready: Array<() => void> = []
  let requests = 0, activitySnapshots = 0
  const store = createProjectLiveState({ client: () => ({ subscribe(topic, observer) {
    observers.set(topic.kind, observer)
    const promise = new Promise<void>(resolve => ready.push(resolve))
    return { close() {}, ready: () => promise, refreshProjection() {
      if (topic.kind === 'session-stages') activitySnapshots++
      return true
    } }
  } }) }, { request: async () => { requests++; throw new Error('Unexpected ordinary GET') } })
  t.after(() => store.dispose())
  const lease = store.acquireProject('http://fixture', 'a')
  const stages = observers.get('session-stages')!
  observers.get('session-summary')!.projectionSnapshot!({ event: 'snapshot', revision: 'summary', data: graph('One') })
  stages.projectionSnapshot!({ event: 'snapshot', revision: 'stages', data: { activity: {} } })
  return { lease, requests: () => requests, snapshots: () => activitySnapshots,
    ready() { for (const resolve of ready) resolve() },
    snapshot() { stages.projectionSnapshot!({ event: 'snapshot', revision: 'recovered', data: { activity: { 'web:one': { stage: 'tool', activeRequestId: 'recovered' } } } }) },
    event(activity?: unknown) { observers.get('sessions')!.event({ type: 'event', cursor: 'fixture:1', topic: activityTopic,
      payload: { event: 'activity', sessionId: 'web:one', ...(activity === undefined ? {} : { activity }) } }) },
  }
}

test('model-less and malformed activity recover an existing stages snapshot over WS, valid replacements do not reread', async t => {
  const f = pushedActivityFixture(t)
  f.ready(); await flush()
  f.event(model('llm'))
  assert.equal(f.snapshots(), 0)
  assert.equal(f.lease.activity.state.value?.stages['web:one'], 'llm')
  for (const activity of [undefined, { stage: 'not-a-stage' }]) {
    const before = f.snapshots()
    f.event(activity)
    assert.equal(f.snapshots(), before + 1, 'recovery requests snapshot:true on the stages subscription')
    f.snapshot()
    await flush()
    assert.equal(f.lease.activity.state.value?.activeRequestIds['web:one'], 'recovered')
  }
  assert.equal(f.requests(), 0)
})

test('activity decoded immediately after snapshot ACK and ready resolve survives the gate continuation', async t => {
  const f = pushedActivityFixture(t)
  f.ready()
  // Deliberately no await: a socket can decode this next frame in the same turn.
  f.event(model('tool', { activeRequestId: 'after-ack' }))
  await flush()
  assert.equal(f.lease.activity.state.value?.stages['web:one'], 'tool')
  assert.equal(f.lease.activity.state.value?.activeRequestIds['web:one'], 'after-ack')
  assert.equal(f.snapshots(), 0)
  assert.equal(f.requests(), 0)
})

test('domain readiness cannot race slow negotiated initial projections with duplicate HTTP or WS reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const observers = new Map<string, LiveObserver>()
  let reads = 0, refreshes = 0
  const store = createProjectLiveState({ client: () => ({ subscribe(topic, observer) {
    observers.set(topic.kind, observer)
    return { ready: async () => {}, close() {}, refreshProjection() { refreshes++; return true } }
  } }) }, { request: async () => { reads++; throw new Error('Unexpected HTTP') } })
  const lease = store.acquireProject('http://fixture', 'a')
  try {
    await flush(); t.mock.timers.tick(850); await flush()
    assert.equal(reads, 0); assert.equal(refreshes, 0)
    observers.get('session-summary')!.projectionSnapshot!({ event: 'snapshot', revision: 'one', data: graph('Slow') })
    observers.get('session-stages')!.projectionSnapshot!({ event: 'snapshot', revision: 'two', data: { activity: {} } })
    await lease.read()
    assert.equal(lease.sessions.state.value?.[0]?.title, 'Slow')
    assert.equal(reads, 0); assert.equal(refreshes, 0)
  } finally { lease.release(); store.dispose() }
})

for (const first of ['stages', 'summary', 'ack']) test(`restored snapshots unblock the ChatTab sessions read before fallback (${first} first)`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const observers = new Map<string, LiveObserver>()
  let reads = 0, refreshes = 0
  const store = createProjectLiveState({ client: () => ({ subscribe(topic, observer) {
    observers.set(topic.kind, observer)
    return { ready: async () => { throw new Error('unavailable') }, close() {}, refreshProjection() { refreshes++; return true } }
  } }) }, { request: async () => { reads++; throw new Error('Unexpected HTTP') } })
  t.after(() => store.dispose())
  const lease = store.acquireProject('http://fixture', 'a')
  let mounted = false
  void lease.sessions.read().then(() => { mounted = true })
  for (const observer of observers.values()) observer.reset('project-removed')
  await flush()
  assert.equal(mounted, false)
  assert.equal(lease.sessions.state.status, 'forbidden')
  const restore = () => observers.get('sessions')!.reset('project-restored')
  if (first !== 'ack') restore()
  await flush()
  assert.equal(mounted, false, 'restoration alone is not a summary')
  const stages = () => observers.get('session-stages')!.projectionSnapshot!({ event: 'snapshot', revision: 'stages', data: { activity: {} } })
  if (first === 'stages') stages()
  observers.get('session-summary')!.projectionSnapshot!({ event: 'snapshot', revision: 'summary', data: graph('Restored') })
  if (first !== 'stages') stages()
  if (first === 'ack') restore()
  await flush()
  assert.equal(lease.sessions.state.value?.[0]?.title, 'Restored')
  assert.equal(mounted, true)
  t.mock.timers.tick(11_000); await flush()
  assert.equal(reads, 0)
  assert.equal(refreshes, first === 'ack' ? 0 : 2, 'request only missing snapshots on restoration')
})


test('large WS summary replaces one validated row, reorders activity and keeps immutable snapshots through recovery', t => {
  const observers = new Map<string, LiveObserver>()
  let refreshes = 0
  const store = createProjectLiveState({ client: () => ({ subscribe(topic, observer) {
    observers.set(topic.kind, observer)
    return { close() {}, ready: async () => {}, refreshProjection() { refreshes++; return true } }
  } }) })
  t.after(() => store.dispose())
  const lease = store.acquireProject('http://fixture', 'a')
  const summary = observers.get('session-summary')!
  const topic = { kind: 'session-summary', projectId: 'a', scope: 'navigation' } as const
  const sessions = Array.from({ length: 10_000 }, (_, i) => ({
    sessionId: i === 0 ? '__proto__' : `web:${i}`, title: `Title ${i}`, lastActivityAt: new Date(1e12 + i).toISOString(),
  }))
  summary.projectionSnapshot!({ event: 'snapshot', revision: '0', data: { sessions } })
  observers.get('session-stages')!.projectionSnapshot!({ event: 'snapshot', revision: 's', data: { activity: {} } })
  const delta = (i: number, upsert: unknown[], removed: string[] = []) => summary.event({ type: 'event', cursor: `fixture:${i}`, topic,
    payload: { event: 'delta', revision: String(i), base: String(i - 1), upsert, removed } })
  const initial = lease.sessions.state.value!
  const inactive = lease.activity.state.value!
  delta(1, [{ ...sessions[0], title: 'New', folderId: 'temporary' }])
  const next = lease.sessions.state.value!
  assert.equal(next.filter((row, i) => row === initial[i]).length, 9_999)
  assert.equal(initial.at(-1)!.title, 'Title 0')
  assert.equal(next.at(-1)!.title, 'New')
  assert.equal(lease.activity.state.value, inactive, 'same directory and order need no activity rebuild')
  const event = (activity: unknown) => observers.get('sessions')!.event({ type: 'event', cursor: 'fixture:1', topic: activityTopic,
    payload: { event: 'activity', sessionId: '__proto__', activity } })
  event(model('tool', { activeRequestId: 'turn' }))
  const running = lease.activity.state.value!
  assert.equal(inactive.stages['__proto__'], 'inactive')
  assert.equal(running.stages['__proto__'], 'tool')
  assert.equal(running.activeRequestIds['__proto__'], 'turn')
  assert.equal(running.recoveries, inactive.recoveries)
  event(model('idle'))
  assert.equal(running.activeRequestIds['__proto__'], 'turn')
  assert.equal(Object.hasOwn(lease.activity.state.value!.activeRequestIds, '__proto__'), false)
  delta(2, [{ ...sessions[0], lastActivityAt: '2026-01-01' }])
  assert.equal(lease.sessions.state.value![0]!.folderId, undefined)
  assert.equal(lease.sessions.state.value![0]!.sessionId, '__proto__')
  assert.equal(Object.keys(lease.activity.state.value!.stages)[0], '__proto__')
  assert.equal(lease.activity.state.value!.stages['__proto__'], 'idle')
  delta(3, [], ['__proto__'])
  assert.equal(Object.hasOwn(lease.activity.state.value!.stages, '__proto__'), false)
  assert.equal(refreshes, 0)
  const valid = lease.sessions.state.value
  delta(4, [{ ...sessions[1], projectId: 'foreign' }])
  assert.equal(refreshes, 1)
  assert.equal(lease.sessions.state.value, valid)
  summary.projectionSnapshot!({ event: 'snapshot', revision: '4', data: { sessions: [sessions[1]] } })
  delta(5, [{ ...sessions[1], title: 'Recovered' }])
  assert.deepEqual(lease.sessions.state.value!.map(s => s.title), ['Recovered'])
  assert.deepEqual(lease.activity.state.value!.stages, { 'web:1': 'inactive' })
})


for (const ackFirst of [true, false]) test(`Project removal drops an in-flight activity overlay before same-ID restoration (ACK first=${ackFirst})`, async t => {
  const f = fixture(t)
  const lease = f.store.acquireProject('http://fixture', 'a')
  const domain = f.observers.get(realtimeTopicKey(activityTopic))!
  const summary = f.observers.get(realtimeTopicKey({ kind: 'session-summary', scope: 'navigation', projectId: 'a' }))!
  const stages = f.observers.get(realtimeTopicKey({ kind: 'session-stages', projectId: 'a' }))!
  await f.tick()
  f.requests[0]!.finish(graph('Old'), 200, '"old-summary"')
  f.requests[1]!.finish({ activity: {} }, 200, '"old-stages"')
  await lease.read()
  const pending = lease.activity.refresh()
  await f.tick()
  const stale = f.requests.at(-1)!
  assert.equal(stale.headers.get('If-None-Match'), '"old-stages"')
  const send = (activity: unknown) => f.event(activityTopic, { event: 'activity', sessionId: 'web:one', activity })
  send(model('tool', { activeRequestId: 'old', recovery: { id: 'old', reason: 'stopped' } }))
  assert.equal(lease.activity.state.value!.activeRequestIds['web:one'], 'old')
  // Test both legacy domain-only removal and projection-specific resets.
  if (ackFirst) { stages.reset('project-removed'); summary.reset('project-removed') }
  domain.reset('project-removed')
  assert.ok(stale.signal.aborted)
  assert.equal(lease.activity.state.value, undefined)
  assert.equal(lease.sessions.state.value, undefined)
  if (!ackFirst) domain.reset('project-restored')
  stages.projectionSnapshot!({ event: 'snapshot', revision: 'stages', data: { activity: {} } })
  assert.deepEqual(lease.activity.state.value, { stages: {}, activeRequestIds: {}, recoveries: {} }, 'old directory is unavailable')
  summary.projectionSnapshot!({ event: 'snapshot', revision: 'summary', data: graph('New') })
  assert.deepEqual(lease.activity.state.value, { stages: { 'web:one': 'inactive' }, activeRequestIds: {}, recoveries: {} })
  send(model('llm', { activeRequestId: 'new' }))
  if (ackFirst) domain.reset('project-restored')
  stale.finish({ activity: { 'web:one': { stage: 'tool', activeRequestId: 'stale' } } })
  await pending
  await f.tick()
  assert.equal(lease.sessions.state.value?.[0]!.title, 'New')
  assert.deepEqual(lease.activity.state.value, { stages: { 'web:one': 'llm' }, activeRequestIds: { 'web:one': 'new' }, recoveries: {} })
  assert.equal(f.requests.length, 3)
  const fresh = lease.refresh()
  await f.tick()
  assert.equal(f.requests.length, 5)
  for (const request of f.requests.slice(3)) {
    assert.equal(request.headers.has('If-None-Match'), false, 'do not reuse a pre-removal HTTP baseline')
    request.finish(request.path.endsWith('/stages') ? { activity: {} } : graph('Fresh'))
  }
  await fresh
})
