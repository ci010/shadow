import assert from 'node:assert/strict'
import { EventEmitter, on, once } from 'node:events'
import { test } from 'node:test'
import { Hono } from 'hono'
import WebSocket, { type RawData } from 'ws'
import { serveGateway } from '../gateway/server.ts'
import { normalizeGatewayUpgradeRequest } from '../gateway/websocket.ts'
import { RealtimeHub, registerRealtimeRoute } from './hub.ts'
import { readConversationSnapshot } from '../sessions/conversation-snapshot.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { RealtimeTopic } from './protocol.ts'
import { parseRealtimeSocketCommand, REALTIME_SUBSCRIBE_BYTES } from './subscription.ts'

test('real live socket switches chat independently, authorizes each topic and resumes or requests a snapshot', { timeout: 5000 }, async () => {
  const hub = new RealtimeHub({ journalCount: 3, heartbeatMs: 60_000 })
  const project = hub.registerProject('main')
  const other = hub.registerProject('other')
  const app = new Hono()
  const authorize = (request: Request) => request.headers.get('authorization') === 'Bearer fixture'
  const sidebar = { kind: 'projects' } as const
  const first = { kind: 'chat', projectId: 'main', sessionId: 'first' } as const
  const next = { ...first, sessionId: 'next' }
  const denied = { ...first, projectId: 'other' }
  const checks: RealtimeTopic[] = []
  registerRealtimeRoute(app, hub, {
    allowDirect: true,
    authorize,
    authorizeTopic: (request, topic) => { checks.push(topic); return authorize(request) && topic.projectId !== 'other' },
  })
  const server = serveGateway(app, { host: '127.0.0.1', port: 0 })
  let socket: WebSocket | undefined
  try {
    await server.ready
    const base = `127.0.0.1:${server.addr.port}`
    const path = '/api/live/ws'
    assert.equal((await fetch(`http://${base}${path}`)).status, 401)
    socket = new WebSocket(`ws://${base}${path}`, { headers: { authorization: 'Bearer fixture' } })
    const messages = on(socket, 'message', { signal: AbortSignal.timeout(3500) })
    const receive = async () => JSON.parse(((await messages.next()).value as [RawData])[0].toString())
    await once(socket, 'open')
    const subscribe = (id: number, subscriptions: Array<{ topic: RealtimeTopic; cursor?: string }>) =>
      socket!.send(JSON.stringify({ type: 'subscribe', id, subscriptions }))
    subscribe(1, [{ topic: sidebar }, { topic: first }, { topic: denied }])
    assert.deepEqual(await receive(), { type: 'subscribed', id: 1, cursor: hub.cursor,
      added: [{ topic: sidebar, reason: 'initial' }, { topic: first, reason: 'initial' }], removed: [], rejected: [denied] })
    const cursor = hub.cursor
    project.chat('first', 'old-active')
    project.chat('next', 'replay')
    other.chat('first', 'hidden')
    assert.equal((await receive()).payload, 'old-active')
    subscribe(2, [{ topic: sidebar, cursor: 'ignored-because-unchanged' }, { topic: next, cursor }])
    assert.equal((await receive()).payload, 'replay')
    assert.deepEqual(await receive(), { type: 'subscribed', id: 2, cursor: hub.cursor,
      added: [{ topic: next }], removed: [first], rejected: [] })
    project.chat('first', 'not-delivered')
    hub.invalidateProjects()
    project.chat('next', 'live')
    assert.deepEqual((await receive()).topic, sidebar)
    assert.equal((await receive()).payload, 'live')
    subscribe(3, [{ topic: sidebar }, { topic: first, cursor }])
    assert.deepEqual(await receive(), { type: 'subscribed', id: 3, cursor: hub.cursor,
      added: [{ topic: first, reason: 'expired' }], removed: [next], rejected: [] })
    project.close()
    assert.deepEqual(await receive(), { type: 'topic-reset', cursor: hub.cursor, topics: [first],
      reason: 'project-removed', unavailable: [first] })
    hub.invalidateProjects()
    assert.deepEqual((await receive()).topic, sidebar)
    assert.deepEqual(checks, [sidebar, first, denied, sidebar, next, sidebar, first])
    assert.equal(hub.stats.clients, 1)
    const closed = once(socket, 'close')
    subscribe(3, [])
    assert.equal((await closed)[0], 1008)
    assert.equal(hub.stats.clients, 0)
    await messages.return?.()
  } finally {
    socket?.terminate()
    hub.close()
    await server.shutdown()
    await server.finished
  }
})

test('subscription commands reject malformed input, duplicates and oversized frames', () => {
  const topic = { kind: 'projects' }
  assert.throws(() => parseRealtimeSocketCommand('x'.repeat(REALTIME_SUBSCRIBE_BYTES + 1)), /too large/)
  assert.throws(() => parseRealtimeSocketCommand(JSON.stringify({ type: 'subscribe', id: -1, subscriptions: [] })))
  assert.throws(() => parseRealtimeSocketCommand(JSON.stringify({ type: 'subscribe', id: 0, subscriptions: [{ topic }, { topic }] })), /Duplicate/)
  assert.throws(() => parseRealtimeSocketCommand(JSON.stringify({ type: 'subscribe', id: 0, subscriptions: [{ topic, cursor: 12 }] })))
})

test('upgrade tickets are single-use, origin-bound and revoked with their browser session', { timeout: 5000 }, async () => {
  const app = new Hono()
  const hub = new RealtimeHub()
  const owner = new AbortController()
  let ticketRequest: Request | undefined
  const received = Promise.withResolvers<{ report: unknown; request: Request | undefined }>()
  hub.registerProject('main', undefined, undefined, (report, request) => received.resolve({ report, request }))
  hub.registerProject('other', undefined, undefined, () => received.reject(new Error('denied topic')))
  app.use('*', async (c, next) => { normalizeGatewayUpgradeRequest(c); await next() })
  registerRealtimeRoute(app, hub, {
    authorize: request => request.headers.get('authorization') === 'Bearer fixture',
    ownerSignal: request => { ticketRequest = request; return owner.signal }, authorizeTopic: (_, topic) => topic.projectId === 'main',
  })
  const gateway = serveGateway(app, { host: '127.0.0.1', port: 0 })
  const sockets: WebSocket[] = []
  try {
    await gateway.ready
    const origin = `http://127.0.0.1:${gateway.addr.port}`
    const path = '/api/live/ws'
    assert.equal((await fetch(origin + path, { method: 'POST' })).status, 401)
    const issue = async () => {
      const response = await fetch(origin + path, { method: 'POST', headers: { origin, authorization: 'Bearer fixture' } })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
      const { protocol, proof } = await response.json()
      return [protocol, proof] as string[]
    }
    const open = (protocols: string[], clientOrigin = origin) => {
      const socket = new WebSocket(origin.replace('http:', 'ws:') + path, protocols, { origin: clientOrigin, handshakeTimeout: 2000 })
      sockets.push(socket)
      return socket
    }
    const rejects = async (socket: WebSocket) => {
      const [, response] = await once(socket, 'unexpected-response', { signal: AbortSignal.timeout(2000) })
      assert.equal(response.statusCode, 401)
      response.resume()
      socket.on('error', () => {})
      socket.terminate()
    }
    const first = await issue()
    await rejects(open(first, 'https://other.invalid'))
    const socket = open(first)
    await once(socket, 'open')
    assert.equal(socket.protocol, 'shadow.live.v1')
    const report = { clientId: crypto.randomUUID(), visible: true, focused: true, interactionAgeMs: 3,
      system: { idleSeconds: 1, locked: false, display: 'attached' } }
    socket.send(JSON.stringify({ type: 'presence', projectId: 'other', report }))
    socket.send(JSON.stringify({ type: 'presence', projectId: 'main', report: { ...report, nodeId: 'forged' } }))
    socket.send(JSON.stringify({ type: 'presence', projectId: 'main', report }))
    const accepted = await received.promise
    assert.deepEqual(accepted.report, report)
    assert.equal(accepted.request?.method, 'POST')
    assert.equal(accepted.request, ticketRequest)
    await rejects(open(first))
    const unused = await issue()
    const closed = once(socket, 'close')
    owner.abort()
    assert.equal((await closed)[0], 1008)
    await rejects(open(unused))
  } finally {
    for (const socket of sockets) socket.terminate()
    hub.close()
    await gateway.shutdown()
    await gateway.finished
  }
})

test('dirty projection churn degrades an active topic without dropping chat, then retries that topic', { timeout: 5000 }, async () => {
  const diagnostics: string[] = []
  const details: unknown[] = []
  const hub = new RealtimeHub({ diagnostic: (reason, detail) => { diagnostics.push(reason); details.push(detail) } })
  let churnBatch = false, churnActive = 0, id = 'initial'
  const publisher = hub.registerProject('main', undefined, undefined, undefined, () => {
    if (churnBatch) publisher.invalidateIo!('run') // same topic becomes dirty while batch is in progress
    else if (churnActive > 0) { churnActive--; hub.invalidateProjects() }
    return { runs: [{ id }] }
  })
  const app = new Hono()
  registerRealtimeRoute(app, hub, { allowDirect: true, authorize: () => true, authorizeTopic: () => true })
  const server = serveGateway(app, { host: '127.0.0.1', port: 0 })
  let socket: WebSocket | undefined
  try {
    await server.ready
    socket = new WebSocket(`ws://127.0.0.1:${server.addr.port}/api/live/ws`)
    const messages = on(socket, 'message', { signal: AbortSignal.timeout(3500) })
    const receive = async () => JSON.parse(((await messages.next()).value as [RawData])[0].toString())
    await once(socket, 'open')
    const chat = { kind: 'chat', projectId: 'main', sessionId: 'fixture' }
    const projection = { kind: 'io-runs', projectId: 'main' }
    const subscribe = (id: number) => socket!.send(JSON.stringify({ type: 'subscribe', id, subscriptions: [{ topic: chat }, { topic: projection, snapshot: true }] }))
    subscribe(1)
    assert.deepEqual((await receive()).projections[0].snapshot.data, { runs: [{ id: 'initial' }] })
    // One real domain event and exactly three unrelated mutations during its
    // reads; no second domain event arrives to rescue a discarded dirty flag.
    id = 'only update'; churnActive = 3; publisher.invalidateIo!('run')
    const recovered = await receive()
    assert.deepEqual(recovered.topic, projection)
    assert.equal(recovered.payload.event, 'snapshot')
    assert.deepEqual(recovered.payload.data, { runs: [{ id: 'only update' }] })
    assert.deepEqual(diagnostics, ['projection-update-unstable'])
    assert.deepEqual(details, [{ kind: 'io-runs' }])
    // Refresh the already active projection, including its real dirty drain.
    id = 'after refresh'; churnBatch = true; subscribe(2)
    const ack = await receive()
    assert.equal(ack.type, 'subscribed')
    assert.deepEqual(ack.projections, [{ topic: projection, error: 'projection_unavailable' }])
    assert.deepEqual(diagnostics, ['projection-update-unstable', 'projection-batch-unstable'])
    publisher.chat('fixture', 'still live')
    assert.equal((await receive()).payload, 'still live')
    churnBatch = false
    const updated = await receive() // bounded retry succeeds without another domain event
    assert.deepEqual(updated.topic, projection)
    assert.equal(updated.payload.event, 'snapshot')
    assert.deepEqual(updated.payload.data, { runs: [{ id: 'after refresh' }] })
    assert.equal(hub.stats.clients, 1)
    await messages.return?.()
  } finally { socket?.terminate(); hub.close(); await server.shutdown(); await server.finished }
})

class DiagnosticSocket extends EventEmitter {
  OPEN = 1
  readyState = 1
  bufferedAmount = 0
  frames: string[] = []
  send(text: string) { this.frames.push(text) }
  close() { this.readyState = 3; this.emit('close') }
  terminate() { this.close() }
  subscribe(conversation = false) {
    const topic = conversation
      ? { kind: 'chat', projectId: 'private-project', sessionId: 'private-session' }
      : { kind: 'folders', projectId: 'private-project' }
    this.emit('message', Buffer.from(JSON.stringify({ type: conversation ? 'openConversation' : 'subscribe', id: 1,
      subscriptions: [{ topic }], ...(conversation ? { conversations: [topic] } : {}) })), false)
  }
}
const flushDiagnostics = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }

test('subscription churn retries only at the batch watermark, with bounded kind diagnostics', async () => {
  const diagnostics: unknown[] = []
  const hub = new RealtimeHub({ diagnostic: (...args) => diagnostics.push(args) })
  let pulls = 0
  hub.registerProject('private-project', undefined, undefined, undefined, () => {
    pulls++
    hub.invalidateProjects()
    return { secret: 'private-content' }
  })
  try {
    for (let i = 0; i < 2; i++) {
      const socket = new DiagnosticSocket()
      hub.connectSocket(socket as unknown as WebSocket, () => true)
      socket.subscribe()
      await flushDiagnostics()
      assert.equal(JSON.parse(socket.frames[0]).projections[0].error, 'projection_unavailable')
      socket.close()
    }
    assert.equal(pulls, 6)
    assert.equal(diagnostics.length, 1)
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-/)
    assert.partialDeepStrictEqual(diagnostics[0], ['projection-batch-unstable', {
      retries: 2, kinds: [{ kind: 'folders', reads: 3 }],
    }])
  } finally { hub.close() }
})

test('blocked projection phase reports dispatch delay, reader and baseline even before timers run', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const diagnostics: unknown[] = []
  const hub = new RealtimeHub({ diagnostic: (...args) => diagnostics.push(args) })
  hub.registerProject('private-project', undefined, undefined, undefined, topic => {
    if (topic.kind === 'folders') now += 1300
    return { toJSON() { now += 400; return 'private-content' } }
  })
  const socket = new DiagnosticSocket()
  hub.connectSocket(socket as unknown as WebSocket, () => true)
  try {
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'subscribe', id: 1,
      subscriptions: ['folders', 'nodes'].map(kind => ({ topic: { kind, projectId: 'private-project' } })),
    })), false)
    await flushDiagnostics()
    assert.equal(JSON.parse(socket.frames[0]).projections.length, 2)
    assert.deepEqual(diagnostics, [['subscription-slow-projection', {
      elapsedMs: 2100, retries: 0,
      kinds: [
        { kind: 'folders', reads: 1, pending: 0, maxQueueMs: 0, maxCallMs: 1300, maxReadMs: 1300, maxBaselineMs: 400 },
        { kind: 'nodes', reads: 1, pending: 0, maxQueueMs: 1300, maxCallMs: 0, maxReadMs: 400, maxBaselineMs: 400 },
      ],
    }]])
  } finally { hub.close() }
})

test('timer includes pending reads and does not duplicate the completion warning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 })
  t.mock.method(performance, 'now', () => Date.now())
  const diagnostics: unknown[] = []
  const hub = new RealtimeHub({ diagnostic: (...args) => diagnostics.push(args) })
  const pending = Promise.withResolvers<unknown>()
  hub.registerProject('private-project', undefined, undefined, undefined, () => pending.promise)
  const socket = new DiagnosticSocket()
  hub.connectSocket(socket as unknown as WebSocket, () => true)
  try {
    socket.subscribe()
    t.mock.timers.tick(2000)
    assert.partialDeepStrictEqual(diagnostics, [['subscription-slow-projection', {
      elapsedMs: 2000, retries: 0, kinds: [{ kind: 'folders', pending: 1, maxReadMs: 2000 }],
    }]])
    t.mock.timers.tick(31_000)
    pending.resolve([])
    await flushDiagnostics()
    assert.equal(diagnostics.length, 1)
    assert.equal(JSON.parse(socket.frames.at(-1)!).type, 'subscribed')
  } finally { hub.close() }
})

test('socket diagnostics classify failures without leaking errors and throttle across reconnects', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 })
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ diagnostic: reason => diagnostics.push(reason) })
  hub.registerProject('private-project', undefined, async () => { throw new Error('secret ticket URL payload') }, undefined,
    async () => { throw new Error('secret projection') })
  const connect = (authorize = () => true) => {
    const socket = new DiagnosticSocket()
    hub.connectSocket(socket as unknown as WebSocket, authorize)
    return socket
  }
  try {
    for (let i = 0; i < 5; i++) {
      const socket = connect()
      socket.subscribe(true)
      await flushDiagnostics()
      socket.close()
      const projection = connect()
      projection.subscribe()
      await flushDiagnostics()
      projection.emit('error', new Error('secret socket URL'))
      projection.emit('error', new Error('late secret'))
      const fatal = connect(() => { throw new Error('secret authorization') })
      fatal.subscribe()
      await flushDiagnostics()
    }
    assert.deepEqual(diagnostics, ['subscription-conversation-failed', 'subscription-projection-failed', 'socket-error', 'subscription-failed'])
    assert.equal(hub.stats.clients, 0)
    t.mock.timers.tick(30_000)
    connect().emit('error', new Error('secret'))
    assert.equal(diagnostics.at(-1), 'socket-error')
    assert.equal(diagnostics.length, 5)
  } finally { hub.close() }
})

test('slow subscription diagnostics distinguish phases and clear on ACK, close and hub shutdown', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 })
  for (const phase of ['conversation', 'projection'] as const) {
    for (const ending of ['ack', 'close', 'hub'] as const) {
      const diagnostics: string[] = []
      const hub = new RealtimeHub({ diagnostic: reason => diagnostics.push(reason) })
      let resolve!: (value: unknown) => void
      const pending = new Promise<unknown>(done => { resolve = done })
      hub.registerProject('private-project', undefined, async () => await pending as { data: unknown }, undefined, () => pending)
      const socket = new DiagnosticSocket()
      hub.connectSocket(socket as unknown as WebSocket, () => true)
      socket.subscribe(phase === 'conversation')
      t.mock.timers.tick(1999)
      assert.deepEqual(diagnostics, [])
      if (ending === 'ack') {
        t.mock.timers.tick(1)
        assert.deepEqual(diagnostics, [`subscription-slow-${phase}`])
        t.mock.timers.tick(10_000)
        assert.equal(diagnostics.length, 1)
        resolve(phase === 'conversation' ? { data: {} } : [])
        await flushDiagnostics()
        assert.equal(JSON.parse(socket.frames.at(-1)!).type, 'subscribed')
      } else if (ending === 'close') socket.close()
      else hub.close()
      const count = diagnostics.length
      t.mock.timers.tick(60_000)
      assert.equal(diagnostics.length, count, 'no late slow warning after cleanup')
      if (ending !== 'ack') {
        resolve(phase === 'conversation' ? { data: {} } : [])
        await flushDiagnostics()
        assert.equal(socket.frames.filter(frame => JSON.parse(frame).type === 'subscribed').length, 0)
      }
      hub.close()
    }
  }
})

test('successful ACK clears slow timer and later projection push failure is diagnosed once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 })
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ diagnostic: reason => diagnostics.push(reason) })
  let fail = false
  const publisher = hub.registerProject('private-project', undefined, undefined, undefined, async () => {
    if (fail) throw new Error('private payload URL ticket')
    return []
  })
  try {
    const socket = new DiagnosticSocket()
    hub.connectSocket(socket as unknown as WebSocket, () => true)
    socket.subscribe()
    await flushDiagnostics()
    assert.equal(JSON.parse(socket.frames.at(-1)!).type, 'subscribed')
    t.mock.timers.tick(2500)
    assert.deepEqual(diagnostics, [])
    fail = true
    publisher.invalidateResource!('folders')
    await flushDiagnostics()
    assert.deepEqual(diagnostics, ['projection-update-failed'])
    assert.equal(hub.stats.clients, 0)
    t.mock.timers.tick(60_000)
    assert.deepEqual(diagnostics, ['projection-update-failed'])
  } finally { hub.close() }
})

test('a stale projection push neither blocks the replacement lease nor disconnects it on late failure', async () => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ deferProjectReady: true, projectExists: () => true, diagnostic: reason => diagnostics.push(reason) })
  const socket = new DiagnosticSocket()
  const projectId = 'main'
  const topic = { kind: 'folders', projectId }
  const gate = Promise.withResolvers<unknown>()
  let pending = false, revision = 0
  const old = hub.registerProject(projectId, undefined, undefined, undefined, () => pending ? gate.promise : { revision })
  const subscribe = (id: number) => socket.emit('message', Buffer.from(JSON.stringify({ type: 'subscribe', id,
    subscriptions: [{ topic, snapshot: true }] })), false)
  try {
    hub.projectReady(projectId)
    hub.connectSocket(socket as unknown as WebSocket, () => true)
    subscribe(1)
    await flushDiagnostics()
    pending = true
    old.invalidateResource!('folders')
    old.close()
    const next = hub.registerProject(projectId, undefined, undefined, undefined, () => ({ revision }))
    hub.projectReady(projectId)
    subscribe(2)
    await flushDiagnostics()
    revision++
    next.invalidateResource!('folders')
    await flushDiagnostics()
    assert.deepEqual(socket.frames.map(frame => JSON.parse(frame).type), ['subscribed', 'topic-reset', 'topic-reset', 'subscribed', 'event'])
    gate.reject(new Error('old reader closed'))
    await flushDiagnostics()
    assert.equal(hub.stats.clients, 1)
    assert.deepEqual(diagnostics, [])
  } finally { hub.close() }
})

test('deferred leases stay unavailable through failed startup, then restore once and serve snapshots', async () => {
  const calls: string[] = [], diagnostics: string[] = []
  const hub = new RealtimeHub({ deferProjectReady: true, projectExists: id => id === 'main', diagnostic: reason => diagnostics.push(reason) })
  const socket = new DiagnosticSocket()
  const projectId = 'main'
  const chat = { kind: 'chat', projectId, sessionId: 'web:test' }
  const folders = { kind: 'folders', projectId }
  const topics = [chat, folders, { kind: 'logs', projectId }, { kind: 'resources', projectId }]
  const open = (id: number) => socket.emit('message', Buffer.from(JSON.stringify({ type: 'openConversation', id,
    subscriptions: topics.map(topic => ({ topic, snapshot: true })), conversations: [chat] })), false)
  const report = () => socket.emit('message', Buffer.from(JSON.stringify({ type: 'presence', projectId, report: {
    clientId: crypto.randomUUID(), visible: true, focused: true, interactionAgeMs: 3,
    system: { idleSeconds: 1, locked: false, display: 'attached' },
  } })), false)
  const register = () => hub.registerProject(projectId, {
    latest() { calls.push('latest'); return 0 }, query() { calls.push('query'); return [] },
  }, async () => { calls.push('conversation'); return { data: { ready: true } } }, () => calls.push('presence'),
  () => { calls.push('projection'); return { folders: [] } }, () => { calls.push('generation'); return undefined })
  try {
    hub.connectSocket(socket as unknown as WebSocket, () => true)
    open(1)
    await flushDiagnostics()
    const ack = JSON.parse(socket.frames.shift()!)
    assert.equal(ack.projectionSnapshots, true)
    assert.equal(ack.conversationOpen, true)
    assert.deepEqual(ack.added, topics.map(topic => ({ topic, ...(topic === folders ? {} : { reason: 'initial' }), unavailable: true })))
    const failed = register()
    assert.throws(register, /duplicate/)
    failed.close()
    hub.projectReady(projectId)
    const publisher = register()
    failed.close()
    open(2)
    await flushDiagnostics()
    assert.equal(JSON.parse(socket.frames.shift()!).id, 2)
    report()
    publisher.chat(chat.sessionId, 'hidden')
    publisher.generation(chat.sessionId, { event: 'generation', kind: 'reset' })
    publisher.invalidateResource!('folders')
    hub.invalidateNodeInventory()
    assert.equal(hub.stats.journalCount, 0)
    assert.deepEqual(socket.frames, [])
    assert.deepEqual(calls, [])
    hub.projectReady(projectId)
    hub.projectReady(projectId)
    failed.chat(chat.sessionId, 'late')
    assert.deepEqual(socket.frames.splice(0).map(frame => JSON.parse(frame)), [
      { type: 'topic-reset', cursor: hub.cursor, reason: 'project-restored', topics, unavailable: [] },
    ])
    report()
    open(3)
    await flushDiagnostics()
    const restored = JSON.parse(socket.frames.shift()!)
    assert.deepEqual(restored.conversations[0].data, { ready: true, generation: null })
    assert.deepEqual(restored.projections[0].snapshot.data, { folders: [] })
    assert.deepEqual(calls, ['latest', 'presence', 'conversation', 'projection', 'generation'])
    assert.deepEqual(diagnostics, [])
  } finally { hub.close() }
})

test('readiness during async membership ACK restores only new authorized topics after ACK, fencing inventory', async () => {
  const gate = Promise.withResolvers<void>()
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ deferProjectReady: true, diagnostic: reason => diagnostics.push(reason) })
  const socket = new DiagnosticSocket()
  let online = false
  hub.registerProject('other', undefined, undefined, undefined, async () => {
    const snapshot = { online }
    await gate.promise
    return snapshot
  })
  hub.projectReady('other')
  const main = hub.registerProject('main', undefined, async () => ({ data: { ready: true } }))
  const chat = { kind: 'chat', projectId: 'main', sessionId: 'web:test' }
  const denied = { kind: 'sessions', projectId: 'main' }
  const nodes = { kind: 'nodes', projectId: 'other' }
  try {
    hub.connectSocket(socket as unknown as WebSocket, topic => !online || topic.kind !== 'sessions')
    const subscriptions = [chat, nodes, denied].map(topic => ({ topic }))
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'openConversation', id: 1, conversations: [chat], subscriptions })), false)
    online = true
    hub.projectReady('main')
    assert.deepEqual(socket.frames, [])
    gate.resolve()
    await flushDiagnostics()
    const ack = JSON.parse(socket.frames.shift()!)
    assert.equal(ack.added[0].unavailable, true)
    assert.deepEqual(ack.rejected, [denied])
    assert.deepEqual(ack.projections[0].snapshot.data, { online: true })
    assert.deepEqual(JSON.parse(socket.frames.shift()!), { type: 'topic-reset', cursor: hub.cursor, topics: [chat],
      reason: 'project-restored', unavailable: [] })
    main.invalidateSessions()
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'openConversation', id: 2, conversations: [chat], subscriptions })), false)
    await flushDiagnostics()
    assert.deepEqual(JSON.parse(socket.frames.shift()!).conversations[0].data, { ready: true })
    assert.deepEqual(socket.frames, [])
    assert.deepEqual(diagnostics, [])
  } finally { hub.close() }
})

test('conversation open fences only affected chats through projection reads and rechecks authorization', async () => {
  for (const mode of ['other', 'same', 'broad', 'revoked', 'hot', 'missing'] as const) {
    const diagnostics: unknown[] = []
    const hub = new RealtimeHub({ diagnostic: (...args) => diagnostics.push(args) })
    const chat = { kind: 'chat', projectId: 'private-project', sessionId: 'private-session' } as const
    const peer = { ...chat, sessionId: 'peer' }
    let reads = 0, authorized = true
    const publisher = hub.registerProject(chat.projectId, undefined, async id => {
      reads++
      if (mode === 'missing' && id === chat.sessionId) return { error: 'session_not_found' }
      publisher.invalidateActivity(mode === 'hot' ? chat.sessionId : 'organizer')
      return { data: { id } }
    }, undefined, () => {
      if (mode === 'revoked') authorized = false
      if (mode === 'same') publisher.chat(chat.sessionId, 'private')
      else publisher.invalidateSessions(mode === 'broad' ? undefined : 'organizer', undefined, ['work'])
      return []
    })
    try {
      const socket = new DiagnosticSocket()
      hub.connectSocket(socket as unknown as WebSocket, topic => authorized || topic.kind !== 'chat' || topic.sessionId !== chat.sessionId)
      socket.emit('message', Buffer.from(JSON.stringify({ type: 'openConversation', id: 1,
        subscriptions: [chat, peer, { kind: 'folders', projectId: chat.projectId }].map(topic => ({ topic })), conversations: [chat, peer] })), false)
      await flushDiagnostics()
      const ack = JSON.parse(socket.frames[0])
      assert.equal(reads, mode === 'hot' ? 6 : 2)
      const error = mode === 'other' ? undefined : mode === 'revoked' ? 'conversation_unavailable'
        : mode === 'missing' ? 'session_not_found' : 'conversation_changed'
      assert.deepEqual(ack.conversations[0], error ? { topic: chat, error } : { topic: chat, data: { id: chat.sessionId } })
      assert.deepEqual(ack.conversations[1], mode === 'broad' ? { topic: peer, error: 'conversation_changed' } : { topic: peer, data: { id: peer.sessionId } })
      if (mode === 'revoked') assert.deepEqual(ack.rejected, [chat])
      assert.deepEqual(diagnostics, error ? [['subscription-conversation-failed', { cause: mode === 'revoked' ? 'unavailable' : error }]] : [])
    } finally { hub.close() }
  }
})

test('first conversation await fences resources, cross-project inventory, catalog and replaced or revoked leases', async () => {
  for (const mode of ['resource', 'inventory', 'catalog', 'replacement', 'revoked'] as const) {
    const hub = new RealtimeHub({ diagnostic() {} })
    const gate = Promise.withResolvers<void>()
    let reads = 0, authorized = true
    const reader = async () => {
      const revision = ++reads
      if (revision === 1) await gate.promise
      return { data: { revision } }
    }
    const publisher = hub.registerProject('private-project', undefined, reader)
    const other = hub.registerProject('other')
    try {
      const socket = new DiagnosticSocket()
      hub.connectSocket(socket as unknown as WebSocket, () => authorized)
      socket.subscribe(true)
      assert.equal(reads, 1)
      if (mode === 'resource') publisher.invalidateResource!('channels')
      if (mode === 'inventory') other.invalidateResource!('folders')
      if (mode === 'catalog') hub.invalidateProjects()
      if (mode === 'replacement') {
        publisher.close()
        hub.registerProject('private-project', undefined, reader)
      }
      if (mode === 'revoked') { authorized = false; publisher.invalidateResource!('folders') }
      gate.resolve()
      await flushDiagnostics()
      const ack = JSON.parse(socket.frames[0])
      if (mode === 'revoked') {
        assert.equal(reads, 1)
        assert.equal(ack.conversations[0].error, 'conversation_unavailable')
        assert.deepEqual(ack.added, [])
        assert.equal(ack.rejected.length, 1)
      } else assert.deepEqual(ack.conversations[0].data, { revision: 2 }, mode)
    } finally { hub.close() }
  }
})

test('logical snapshot resolving a migration alias cannot join the alias journal at a stale cursor', async () => {
  const hub = new RealtimeHub({ diagnostic() {} })
  const state = { sessionId: 'canonical', projectId: 'private-project', segmentIndex: 0 }
  const manager = {
    readSessionState: async () => state,
    assertHistoricalFolderAccess: async () => {},
    getHistory: async () => ({ messages: [], total: 0 }),
    getCommandResults: async () => [],
    getSessionDetails: async () => state,
    getActiveSession: () => undefined,
  } as unknown as SessionManager
  let resolved = false
  const publisher = hub.registerProject(state.projectId, undefined, async id => {
    const result = await readConversationSnapshot(manager, id)
    resolved = !!result.data
    publisher.invalidateSessions(state.sessionId, undefined, ['history'])
    return result
  })
  try {
    const socket = new DiagnosticSocket()
    hub.connectSocket(socket as unknown as WebSocket, () => true)
    socket.subscribe(true)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(resolved, 'history lookup itself can resolve a different logical owner')
    const ack = JSON.parse(socket.frames[0])
    assert.deepEqual(ack.added, [])
    assert.equal(ack.rejected.length, 1)
    assert.equal(ack.conversations[0].error, 'conversation_unavailable')
    assert.equal(ack.conversations[0].data, undefined)
    assert.deepEqual(publisher.activeChatSessions!(), [])
  } finally { hub.close() }
})
