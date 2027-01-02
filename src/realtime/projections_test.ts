import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { WebSocket } from 'ws'
import { RealtimeHub } from './hub.ts'
import { SessionReadThrough } from '../sessions/read-through.ts'
import { createSessionInventoryReader } from '../sessions/routes.ts'
import { summaryInventory } from '../sessions/summary-read-model.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { projectionBaseline } from './projections.ts'
import { isRealtimeTopic, realtimeTopicKey, type RealtimeSessionChange } from './protocol.ts'
import { parseRealtimeSocketCommand } from './subscription.ts'
import { projectionPayload, projectionRevision, type ProjectionReader, type ProjectionTopic } from './projections.ts'

class Socket extends EventEmitter {
  OPEN = 1
  readyState = 1
  bufferedAmount = 0
  frames: any[] = []
  send(text: string) { this.frames.push(JSON.parse(text)) }
  close() { this.readyState = 3; this.emit('close') }
  terminate() { this.close() }
  subscribe(id: number, topics: ProjectionTopic[], snapshot = false, cursor?: string) {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'subscribe', id,
      subscriptions: topics.map(topic => ({ topic, ...(snapshot ? { snapshot: true } : {}), ...(cursor ? { cursor } : {}) })) })), false)
  }
  async frame() {
    for (let count = 0; count < 1000; count++) {
      if (this.frames.length) return this.frames.shift()
      await setImmediate()
    }
    throw new Error('No socket frame')
  }
}
const summary = { kind: 'session-summary', projectId: 'fixture', scope: 'navigation' } as const
const runs = { kind: 'io-runs', projectId: 'fixture' } as const
const nodes = { kind: 'nodes', projectId: 'fixture' } as const
function fixture(reader: ProjectionReader, options: ConstructorParameters<typeof RealtimeHub>[0] = {}) {
  const hub = new RealtimeHub({ heartbeatMs: 60_000, ...options })
  const publisher = hub.registerProject('fixture', undefined, undefined, undefined, reader)
  const open = (authorize: (topic: any) => boolean = () => true) => {
    const socket = new Socket()
    hub.connectSocket(socket as unknown as WebSocket, authorize)
    return socket
  }
  return { hub, publisher, open }
}

test('fixed scoped projection topics validate, isolate keys and reject arbitrary RPC', () => {
  assert.ok(isRealtimeTopic(summary))
  assert.notEqual(realtimeTopicKey(summary), realtimeTopicKey({ ...summary, scope: 'full' as const }))
  for (const topic of [{ ...summary, scope: 'other' }, { ...nodes, path: '/api/config' }, { kind: 'get', projectId: 'fixture' }]) {
    assert.equal(isRealtimeTopic(topic), false)
  }
  const command = parseRealtimeSocketCommand(JSON.stringify({ type: 'subscribe', id: 1, subscriptions: [{ topic: summary, snapshot: true }] }))
  assert('subscriptions' in command && command.subscriptions[0].snapshot)
})

test('summary and io produce revisioned keyed upsert/remove; unchanged rows are omitted', () => {
  for (const topic of [summary, runs]) {
    const field = topic.kind === 'session-summary' ? 'sessions' : 'runs'
    const key = topic.kind === 'session-summary' ? 'sessionId' : 'id'
    const before = { [field]: [{ [key]: 'keep' }, { [key]: 'remove' }, { [key]: 'change', name: 'old' }] }
    const data = { [field]: [{ [key]: 'keep' }, { [key]: 'change', name: 'new' }, { [key]: 'add' }] }
    assert.deepEqual(projectionPayload(topic, data, { data: before, revision: 'base' }), {
      event: 'delta', base: 'base', revision: projectionRevision(data),
      upsert: [{ [key]: 'change', name: 'new' }, { [key]: 'add' }], removed: ['remove'],
    })
  }
})

test('subscribe ack contains authoritative snapshot, subsequent summary/io changes push delta without GET', async () => {
  let sessions = [{ sessionId: 'old' }]
  let io = [{ id: 'run' }]
  const f = fixture(topic => topic.kind === 'session-summary' ? { sessions } : { runs: io })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary, runs])
    const ack = await socket.frame()
    assert.equal(ack.projections.length, 2)
    assert.deepEqual(ack.projections[0].snapshot.data, { sessions })
    const base = ack.projections[0].snapshot.revision
    sessions = [{ sessionId: 'new' }]
    f.publisher.invalidateSessions()
    const changed = await socket.frame()
    assert.equal(changed.payload.event, 'delta')
    assert.equal(changed.payload.base, base)
    assert.deepEqual(changed.payload.removed, ['old'])
    io = []
    f.publisher.invalidateIo!('run')
    assert.deepEqual((await socket.frame()).payload.removed, ['run'])
    // Explicit recovery does not require tearing down the shared connection.
    socket.subscribe(2, [summary, runs], true)
    assert.equal((await socket.frame()).projections[0].snapshot.event, 'snapshot')
  } finally { f.hub.close() }
})

test('read-through metadata pushes the same owner progress to both authorized summary subscribers', async () => {
  const sessionId = 'web:shared'
  const at = '2026-01-01T00:00:00.000Z'
  const state = { sessionId, finalReplyTimes: [at] }
  const progress = new SessionReadThrough(':memory:', id => f.publisher.invalidateSessions(id, undefined, ['metadata']))
  const f = fixture(() => ({ sessions: [{ ...state, readThrough: progress.snapshot().get(sessionId) }] }))
  try {
    const clients = [f.open(), f.open()]
    for (const client of clients) {
      client.subscribe(1, [summary])
      assert.deepEqual((await client.frame()).projections[0].snapshot.data.sessions, [state])
    }
    progress.advance(state, at)
    for (const client of clients) assert.deepEqual((await client.frame()).payload.upsert, [{ ...state, readThrough: at }])
  } finally { f.hub.close(); progress.close() }
})

test('snapshot races retry at a mutation watermark and reconnect always resnapshots even after journal expiry', async () => {
  let sessions = [{ sessionId: 'before' }]
  let release!: () => void
  let first = true
  const f = fixture(async () => {
    const captured = structuredClone({ sessions })
    if (first) { first = false; await new Promise<void>(resolve => { release = resolve }) }
    return captured
  }, { journalCount: 1 })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary])
    sessions = [{ sessionId: 'after' }]
    f.publisher.invalidateSessions()
    release()
    const ack = await socket.frame()
    assert.deepEqual(ack.projections[0].snapshot.data, { sessions })
    socket.close()
    sessions = [{ sessionId: 'reconnected' }]
    f.publisher.invalidateSessions(); f.publisher.invalidateSessions()
    const resumed = f.open()
    resumed.subscribe(1, [summary], false, ack.cursor)
    const next = await resumed.frame()
    assert.deepEqual(next.projections[0].snapshot.data, { sessions })
    assert.equal(next.projections[0].snapshot.event, 'snapshot')
  } finally { f.hub.close() }
})

test('authorization is checked again after async inventory reads; revoked viewer receives no body', async () => {
  let release!: () => void
  let allowed = true
  const f = fixture(async () => { await new Promise<void>(resolve => { release = resolve }); return { secret: 'private' } })
  try {
    const socket = f.open(() => allowed)
    socket.subscribe(1, [nodes])
    allowed = false
    release()
    const ack = await socket.frame()
    assert.equal(JSON.stringify(ack).includes('private'), false)
    assert.deepEqual(ack.rejected, [nodes])
    assert.deepEqual(ack.projections, [])
    assert.equal(JSON.stringify(ack).includes('snapshot'), false)
  } finally { f.hub.close() }
})

test('denied inventory never reads or publishes; per-client baselines do not cross viewer boundaries', async () => {
  let reads = 0
  const f = fixture(() => { reads++; return { version: 1, nodes: [] } })
  try {
    const denied = f.open(() => false)
    denied.subscribe(1, [nodes])
    assert.deepEqual((await denied.frame()).rejected, [nodes])
    assert.equal(reads, 0)
    const allowed = f.open()
    allowed.subscribe(1, [nodes])
    assert.ok((await allowed.frame()).projections[0].snapshot)
    const another = f.open()
    another.subscribe(1, [nodes])
    assert.ok((await another.frame()).projections[0].snapshot)
    assert.equal(denied.frames.length, 0)
  } finally { f.hub.close() }
})

test('closing a project lease during a read never sends stale inventory under its replacement', async () => {
  let release!: () => void
  const f = fixture(async () => { await new Promise<void>(resolve => { release = resolve }); return { stale: 'private' } })
  try {
    const socket = f.open()
    socket.subscribe(1, [nodes])
    f.publisher.close()
    f.hub.registerProject('fixture', undefined, undefined, undefined, () => ({ fresh: true }))
    release()
    const ack = await socket.frame()
    assert.equal(JSON.stringify(ack).includes('private'), false)
  } finally { f.hub.close() }
})

test('oversized projection ACK and live update recover without retaining an undelivered delta base', async () => {
  const diagnostics: string[] = []
  let sessionId = 'x'.repeat(1000)
  const f = fixture(() => ({ sessions: [{ sessionId }] }), { clientBytes: 512, diagnostic: reason => diagnostics.push(reason) })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary])
    const unavailable = [{ topic: summary, error: 'projection_unavailable' }]
    assert.deepEqual((await socket.frame()).projections, unavailable)
    sessionId = 'normal'
    f.publisher.invalidateSessions()
    assert.equal((await socket.frame()).payload.event, 'snapshot')
    sessionId = 'z'.repeat(1000)
    f.publisher.invalidateSessions()
    assert.deepEqual(await socket.frame(), { type: 'topic-reset', reason: 'project-restored', cursor: f.hub.cursor, topics: [summary], unavailable: [] })
    socket.subscribe(2, [summary], true)
    assert.deepEqual((await socket.frame()).projections, unavailable)
    f.publisher.invalidateSessions()
    await setImmediate()
    assert.equal(socket.frames.length, 0, 'do not keep requesting the same oversized snapshot')
    sessionId = 'recovered'
    f.publisher.invalidateSessions()
    assert.equal((await socket.frame()).payload.event, 'snapshot')
    assert.deepEqual(diagnostics, ['subscription-projection-oversized', 'projection-update-oversized'])
    assert.equal(socket.readyState, 1)
  } finally { f.hub.close() }
})

test('summary reads only for directory dependencies; other projection triggers remain independent', async () => {
  let summaries = 0, stages = 0, io = 0
  const f = fixture(topic => {
    if (topic.kind === 'session-summary') { summaries++; return { sessions: [] } }
    if (topic.kind === 'session-stages') { stages++; return {} }
    io++; return { runs: [] }
  })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary, { ...summary, scope: 'full' }, { kind: 'session-stages', projectId: 'fixture' }, runs])
    await socket.frame()
    assert.deepEqual([summaries, stages, io], [2, 1, 1])
    f.publisher.invalidateActivity('web:one')
    await setImmediate()
    assert.deepEqual([summaries, stages, io], [2, 1, 1])
    for (const hints of [['history'], ['work'], ['follow-up'], ['history', 'work', 'follow-up']] as const) {
      f.publisher.invalidateSessions('web:one', undefined, hints)
      await setImmediate()
    }
    assert.deepEqual([summaries, stages, io], [2, 4, 4]) // Work-only patches have no stage or IO dependency.
    for (const hints of [['metadata'], ['history', 'activity'], ['background-tasks'], ['scheduled-tasks'],
      ['history', 'future' as RealtimeSessionChange], [], undefined] as const) {
      const before = summaries
      f.publisher.invalidateSessions('web:one', undefined, hints)
      await setImmediate()
      assert.equal(summaries, before + 2)
    }
    f.publisher.invalidateIntegrations!()
    await setImmediate()
    assert.deepEqual([summaries, stages, io], [18, 11, 11])
    assert.equal(socket.frames.length, 0)
  } finally { f.hub.close() }
})

test('mutable reader is serialized once per read and cannot mutate previous delta baselines', async () => {
  let reads = 0, serialized = 0
  const row = { sessionId: 'web:one', title: '' }
  const data = { get sessions() { serialized++; return [row] } }
  const f = fixture(() => { reads++; return data })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary])
    const initial = (await socket.frame()).projections[0].snapshot
    f.publisher.invalidateSessions(row.sessionId, undefined, ['history', 'activity'])
    await setImmediate()
    assert.equal(socket.frames.length, 0)
    row.title = 'First user message'
    f.publisher.invalidateSessions(row.sessionId, undefined, ['history', 'metadata'])
    const delta = (await socket.frame()).payload
    assert.deepEqual(delta, { event: 'delta', base: initial.revision,
      revision: projectionRevision({ sessions: [row] }), upsert: [row], removed: [] })
    row.title = 'Renamed'
    f.publisher.invalidateSessions(row.sessionId, undefined, ['metadata'])
    const renamed = (await socket.frame()).payload
    assert.equal(renamed.base, delta.revision)
    assert.deepEqual(renamed.upsert, [row])
    assert.deepEqual([reads, serialized], [4, 4])
  } finally { f.hub.close() }
})

test('inventory revalidates nested inputs and shares exact row bytes across projection baselines and deltas', async () => {
  const states = Array.from({ length: 1600 }, (_, i) => ({
    sessionId: `web:${i}`, segmentIndex: 0, topic: `Title ${i} 🐝`, workingContext: 'not a DTO field',
    finalReplyTimes: ['2026-01-01'], touchedFolderIds: ['one'],
  }))
  const reader = createSessionInventoryReader({
    listSummaryStates: async () => states, inputs: new Map(), getSessionInferenceDefaults: () => ({ model: 'fixture' }),
    historySessionSummary: () => { throw Error('unnecessary history DTO') },
  } as unknown as SessionManager)
  const first = await reader()
  const before = projectionBaseline(first)
  assert.equal(before.revision, projectionRevision(first))
  assert.equal('workingContext' in first.sessions[0], false)
  assert.equal(projectionBaseline(await reader(), before), before)
  states[2].finalReplyTimes.push('2026-01-02')
  states[3].touchedFolderIds.length = 0
  states.pop()
  const changed = await reader()
  assert.deepEqual(first.sessions[2].finalReplyTimes, ['2026-01-01'])
  assert.equal(changed.sessions[1], first.sessions[1])
  const stringify = JSON.stringify
  let next, delta
  try {
    JSON.stringify = (() => { throw Error('already serialized in the inventory cache') }) as typeof JSON.stringify
    next = projectionBaseline(changed, before)
    delta = projectionPayload(summary, next.data, before, next.revision)
  } finally { JSON.stringify = stringify }
  assert.equal(next.revision, projectionRevision(changed))
  assert.equal(delta.event, 'delta')
  assert.deepEqual(delta.removed, ['web:1599'])
  assert.deepEqual(delta.upsert, [changed.sessions[2], changed.sessions[3]])
  const applied = new Map(first.sessions.map(row => [row.sessionId, row]))
  for (const id of delta.removed) applied.delete(id)
  for (const row of delta.upsert as typeof first.sessions) applied.set(row.sessionId, row)
  assert.equal(JSON.stringify([...applied.values()]), JSON.stringify(changed.sessions))
})

test('only concurrent authorized refreshes share a project/scope read; subscriptions pull again', async () => {
  let reads = 0, authorized = true
  const f = fixture(topic => {
    reads++
    if (topic.kind !== 'session-summary') throw Error('unexpected topic')
    return { sessions: [{ sessionId: topic.scope, reads }] }
  })
  try {
    const a = f.open(), b = f.open(), revoked = f.open(() => authorized)
    for (const socket of [a, b, revoked]) {
      socket.subscribe(1, [summary, { ...summary, scope: 'full' }])
      await socket.frame()
    }
    assert.equal(reads, 6)
    f.publisher.invalidateSessions()
    authorized = false
    for (const socket of [a, b]) {
      const updates = [await socket.frame(), await socket.frame()]
      assert.deepEqual(updates.map(frame => frame.payload.upsert[0].sessionId).sort(), ['full', 'navigation'])
    }
    assert.equal(reads, 8)
    assert.ok(!revoked.frames.some(frame => frame.payload?.upsert))
    a.subscribe(2, [summary], true)
    assert.equal((await a.frame()).projections[0].snapshot.data.sessions[0].reads, 9)
  } finally { f.hub.close() }
})

test('summary snapshot and delta each pull once despite unrelated churn and journal eviction', async () => {
  let reads = 0
  const f = fixture(() => {
    reads++
    f.publisher.chat('session', { event: 'conversation_summary' })
    other.invalidateActivity('session')
    f.publisher.invalidateSessions('session', undefined, ['history', 'work', 'follow-up'])
    f.publisher.invalidateIo!('unrelated')
    other.invalidateSessions()
    return { sessions: [{ sessionId: 'session', reads }] }
  }, { journalCount: 1 })
  const other = f.hub.registerProject('other')
  try {
    const socket = f.open()
    socket.subscribe(1, [summary])
    const ack = await socket.frame()
    assert.equal(reads, 1)
    assert.equal(ack.cursor, f.hub.cursor)
    f.publisher.invalidateSessions('session', undefined, ['metadata'])
    const update = await socket.frame()
    assert.equal(reads, 2)
    assert.equal(update.payload.base, ack.projections[0].snapshot.revision)
    assert.deepEqual(update.payload.upsert, [{ sessionId: 'session', reads: 2 }])
    assert.equal(f.hub.stats.journalCount, 1)
  } finally { f.hub.close() }
})

test('batch retries only changed projections and rechecks carried results at the final cut', async () => {
  let summaries = 0, io = 0
  const f = fixture(topic => {
    if (topic.kind === 'session-summary') return { sessions: [{ sessionId: 'one', version: ++summaries }] }
    if (++io <= 2) f.publisher.invalidateIo!('run')
    return { runs: [{ id: 'run', version: io }] }
  })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary, runs])
    const ack = await socket.frame()
    assert.deepEqual([summaries, io], [1, 3])
    assert.equal(ack.projections[1].snapshot.data.runs[0].version, 3)
    io = 0
    const revoked = f.open(topic => topic.kind !== 'session-summary' || io < 2)
    revoked.subscribe(1, [summary, runs])
    const next = await revoked.frame()
    assert.deepEqual(next.rejected, [summary])
    assert.deepEqual(next.projections.map((entry: { topic: ProjectionTopic }) => entry.topic), [runs])
  } finally { f.hub.close() }
})

test('a carried summary is discarded if its dependency changes while a sibling retries', async () => {
  let summaries = 0, io = 0
  const f = fixture(topic => {
    if (topic.kind === 'session-summary') return { sessions: [{ sessionId: 'one', version: ++summaries }] }
    if (++io === 1) f.publisher.invalidateIo!('run')
    else f.publisher.invalidateIntegrations!()
    return { runs: [{ id: 'run', version: io }] }
  })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary, runs])
    const ack = await socket.frame()
    assert.deepEqual([summaries, io], [2, 2])
    assert.equal(ack.projections[0].snapshot.data.sessions[0].version, 2)
    assert.equal(ack.projections[1].snapshot.data.runs[0].version, 2)
  } finally { f.hub.close() }
})

test('implicit dependencies fence opening snapshots even without subscribers or retained events', async () => {
  for (const resource of ['config', 'automations', 'interactions', 'channels', 'folders', 'nodes'] as const) {
    let reads = 0
    const crossProject = resource === 'folders' || resource === 'nodes'
    const f = fixture(() => {
      const version = ++reads
      if (version === 1) {
        publisher.invalidateResource!(resource)
        publisher.chat('session', 'evict')
      }
      return { version }
    }, { journalCount: 1 })
    const publisher = crossProject ? f.hub.registerProject('other') : f.publisher
    try {
      const socket = f.open()
      socket.subscribe(1, [crossProject ? nodes : summary])
      assert.equal((await socket.frame()).projections[0].snapshot.data.version, 2, resource)
      assert.equal(reads, 2)
    } finally { f.hub.close() }
  }
})

test('a refresh that races a relevant invalidation retries once without losing the delta base', async () => {
  let reads = 0
  const f = fixture(() => {
    const version = ++reads
    if (version === 2) f.publisher.invalidateIntegrations!()
    return { sessions: [{ sessionId: 'session', version }] }
  })
  try {
    const socket = f.open()
    socket.subscribe(1, [summary])
    const ack = await socket.frame()
    f.publisher.invalidateSessions()
    const update = await socket.frame()
    await setImmediate()
    assert.equal(reads, 3)
    assert.equal(update.payload.base, ack.projections[0].snapshot.revision)
    assert.equal(update.payload.upsert[0].version, 3)
    assert.deepEqual(socket.frames, [])
  } finally { f.hub.close() }
})

test('activity fences waiting transitions during mixed snapshots and active summary refreshes', async () => {
  for (const source of ['call', 'input']) {
    let waiting = false, summaries = 0, io = 0
    const row = () => ({ sessionId: 'one', waitingForCall: waiting && source === 'call', executionStatus: waiting ? 'waiting' : 'running' })
    const gate = Promise.withResolvers<void>()
    const f = fixture(async topic => {
      if (topic.kind === 'io-runs') { io++; await gate.promise; return { runs: [] } }
      summaries++
      return { sessions: [row()] }
    })
    try {
      const socket = f.open()
      socket.subscribe(1, [summary, runs])
      await setImmediate() // the original running summary has finished but IO is pending
      waiting = true
      f.publisher.invalidateActivity('one')
      gate.resolve()
      const ack = await socket.frame()
      assert.deepEqual(ack.projections[0].snapshot.data.sessions, [row()])
      assert.deepEqual([summaries, io], [2, 1])
      f.publisher.invalidateIntegrations!() // capture the now stale waiting row
      waiting = false
      f.publisher.invalidateActivity('one')
      const update = await socket.frame()
      assert.equal(update.payload.base, ack.projections[0].snapshot.revision)
      assert.deepEqual(update.payload.upsert, [row()])
      assert.equal(summaries, 4)
    } finally { f.hub.close() }
  }
})

test('another Project becoming ready fences pending inventory and refreshes active inventory only', async () => {
  let online = false, summaries = 0
  const devices = { kind: 'folder-devices', projectId: 'fixture' } as const
  const f = fixture(topic => {
    if (topic.kind === 'session-summary') { summaries++; return { sessions: [] } }
    if (topic.kind === 'io-runs') return { runs: [{ id: 'run', online }] }
    return { online }
  })
  f.hub.registerProject('other')
  try {
    const active = f.open(), opening = f.open()
    const topics = [nodes, devices, runs, summary]
    active.subscribe(1, topics)
    const first = await active.frame()
    assert.equal(first.projections[0].snapshot.data.online, false)
    opening.subscribe(1, topics)
    online = true
    f.hub.projectReady('other')
    const ack = await opening.frame()
    assert.equal(ack.projections[0].snapshot.data.online, true)
    assert.equal(ack.projections[1].snapshot.data.online, true)
    assert.equal(ack.projections[2].snapshot.data.runs[0].online, true)
    const changes = new Map<string, any>()
    for (let i = 0; i < 3; i++) {
      const frame = await active.frame()
      changes.set(frame.topic.kind, frame.payload)
    }
    assert.equal(changes.get('nodes').data.online, true)
    assert.equal(changes.get('folder-devices').data.online, true)
    assert.deepEqual(changes.get('io-runs').upsert, [{ id: 'run', online: true }])
    assert.equal(summaries, 2)
    assert.deepEqual(active.frames, [])
  } finally { f.hub.close() }
})

test('inventory checkpoints and trimmed diffs match full JSON and keyed deltas across edits and reorders', () => {
  const make = (i: number) => ({ sessionId: `s-${i}`, title: `第 ${i} 行 🐝 \"\\\n\ud800` })
  const rows = Array.from({ length: 768 }, (_, i) => make(i))
  let optimized = projectionBaseline(summaryInventory([...rows]))
  let reference = projectionBaseline({ sessions: rows })
  const original = optimized
  assert.equal(optimized.revision, reference.revision)
  for (const mutate of [
    () => { rows.push(make(768)) }, () => { rows.pop() },
    () => { rows[767] = { ...rows[767]!, title: 'last' } },
    () => { rows[512] = { ...rows[512]!, title: 'at checkpoint' } },
    () => { rows[511] = { ...rows[511]!, title: 'before checkpoint' } },
    () => { rows[0] = { ...rows[0]!, title: 'first' } }, () => { rows[300] = { ...rows[300]! } },
    () => { rows.splice(256, 1) }, () => { rows.splice(300, 0, make(256)) },
    () => { rows.splice(251, 29, ...rows.slice(251, 280).reverse()) },
    () => { rows.reverse() }, () => { rows.length = 0 }, () => { rows.push(make(1)) },
  ]) {
    mutate()
    const data = summaryInventory([...rows])
    const next = projectionBaseline(data, optimized)
    const expected = projectionBaseline({ sessions: rows }, reference)
    assert.equal(next.revision, expected.revision)
    assert.equal(next === optimized, expected === reference)
    assert.deepEqual(projectionPayload(summary, next.data, optimized, next.revision),
      projectionPayload(summary, expected.data, reference, expected.revision))
    // A concurrent second viewer can have a different base for the same pull.
    assert.equal(projectionBaseline(data, original).revision, expected.revision)
    optimized = next; reference = expected
  }
})

test('crossing the inventory checkpoint stride boundary still hashes exactly the wire snapshot', () => {
  const rows = Array.from({ length: 16386 }, (_, i) => ({ sessionId: String(i) }))
  let previous: ReturnType<typeof projectionBaseline> | undefined
  for (const count of [16384, 16385, 16386, 16384]) {
    const data = summaryInventory(rows.slice(0, count))
    previous = projectionBaseline(data, previous)
    assert.equal(previous.revision, projectionRevision(data))
  }
})

test('organizer patch bursts cannot starve concurrent stage and IO updates', async () => {
  const diagnostics: string[] = []
  let reads = 0, revision = 0
  const f = fixture(topic => {
    reads++
    if (revision && reads < 10) f.publisher.invalidateSessions('organizer', undefined, ['work'])
    return topic.kind === 'io-runs' ? { runs: [{ id: 'run', revision }] } : { revision }
  }, { diagnostic: reason => diagnostics.push(reason) })
  try {
    const socket = f.open()
    socket.subscribe(1, [runs, { kind: 'session-stages', projectId: 'fixture' }])
    await socket.frame()
    revision++
    f.publisher.invalidateSessions('target')
    await setImmediate()
    assert.deepEqual(diagnostics, [])
    assert.equal(reads, 4)
    assert.deepEqual(socket.frames.map(frame => frame.topic.kind).sort(), ['io-runs', 'session-stages'])
    assert.equal(f.hub.stats.journalCount, 3)
  } finally { f.hub.close() }
})
