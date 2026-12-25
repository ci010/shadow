import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Hono } from 'hono'
import { RealtimeHub, registerRealtimeRoute } from './hub.ts'
import { isRealtimeTopic, type RealtimeTopic } from './protocol.ts'
import { subscribe } from './test-socket.ts'
import { authorizeMainNodeInventory } from '../runtime/node-inventory.ts'
import { GatewayClientAddressRegistry } from '../gateway/server.ts'
import { Bus } from '../bus/bus.ts'
import { WebChannel } from '../channels/web.ts'

const chat = (projectId = 'one'): RealtimeTopic => ({ kind: 'chat', projectId, sessionId: 'web:chat' })

test('ticket admission requires authentication; the retired route and direct upgrades are unavailable', async () => {
  const hub = new RealtimeHub()
  const app = new Hono()
  const addresses = new GatewayClientAddressRegistry()
  registerRealtimeRoute(app, hub, {
    authorize: request => authorizeMainNodeInventory(request, 'fixture-token', addresses),
    authorizeTopic: () => true,
  })
  const url = '/api/live/ws'
  const headers = { Authorization: 'Bearer fixture-token' }
  try {
    assert.equal((await app.request('/api/live?topics=[]', { headers })).status, 404)
    assert.equal((await app.request(url, { headers: { ...headers, Upgrade: 'websocket' } })).status, 401)
    assert.equal((await app.request(url, { method: 'POST' })).status, 401)
    assert.equal((await app.request(url, { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status, 401)
    assert.equal((await app.request(url, { method: 'POST', headers })).status, 200)
    assert.equal(hub.stats.clients, 0)
  } finally { hub.close() }
})

test('session invalidations optionally carry a completed turn identity without changing ordinary refresh events', async () => {
  const hub = new RealtimeHub()
  const publisher = hub.registerProject('one')
  const stream = subscribe(hub, [{ kind: 'sessions', projectId: 'one' }])
  try {
    await stream.ack()
    publisher.invalidateSessions('web:chat', 'completed-turn')
    const finished = await stream.next()
    assert.equal(finished.type, 'event')
    if (finished.type !== 'event') throw new Error('Expected session event')
    assert.deepEqual(finished.payload, { event: 'invalidate', sessionId: 'web:chat', completedTurnId: 'completed-turn' })
    publisher.invalidateSessions('web:chat', 'reply-turn', ['metadata'], true)
    const reply = await stream.next()
    assert(reply.type === 'event')
    assert.deepEqual(reply.payload, { event: 'invalidate', sessionId: 'web:chat', completedTurnId: 'reply-turn', changes: ['metadata'], finalReply: true })
    publisher.invalidateSessions('web:chat')
    const ordinary = await stream.next()
    if (ordinary.type !== 'event') throw new Error('Expected session event')
    assert.deepEqual(ordinary.payload, { event: 'invalidate', sessionId: 'web:chat' })
    publisher.invalidateSessions('web:chat', undefined, ['history'])
    const scoped = await stream.next()
    if (scoped.type !== 'event') throw new Error('Expected session event')
    assert.deepEqual(scoped.payload, { event: 'invalidate', sessionId: 'web:chat', changes: ['history'] })
    publisher.invalidateActivity('web:chat')
    const activity = await stream.next()
    assert(activity.type === 'event')
    assert.deepEqual(activity.payload, { event: 'activity', sessionId: 'web:chat' })
    const model = { stage: 'tool' as const, waitingForCall: false, activeRequestId: 'turn', recovery: null }
    publisher.invalidateActivity('web:chat', model)
    const replacement = await stream.next()
    assert(replacement.type === 'event')
    assert.deepEqual(replacement.payload, { event: 'activity', sessionId: 'web:chat', activity: model })
    assert.deepEqual(replacement.topic, { kind: 'sessions', projectId: 'one' })
    publisher.invalidateActivity('web:chat', { ...model, recovery: { id: 'bad' } } as never)
    const invalid = await stream.next()
    assert(invalid.type === 'event')
    assert.deepEqual(invalid.payload, { event: 'activity', sessionId: 'web:chat' }, 'malformed internal data retains HTTP fallback')
  } finally { stream.close(); hub.close() }
})

test('integration invalidations reuse the authenticated Project feed and reveal no configuration bodies', async () => {
  const hub = new RealtimeHub()
  const publisher = hub.registerProject('one')
  const topic: RealtimeTopic = { kind: 'integrations', projectId: 'one' }
  const stream = subscribe(hub, [topic])
  try {
    await stream.ack()
    publisher.invalidateIntegrations!()
    const event = await stream.next()
    assert(event.type === 'event')
    assert.deepEqual(event.topic, topic)
    assert.deepEqual(event.payload, { event: 'invalidate' })
    assert(isRealtimeTopic(topic))
  } finally { stream.close(); hub.close() }
})

test('host catalog topic is available without a project runtime and replays changes', async () => {
  const hub = new RealtimeHub()
  const topic: RealtimeTopic = { kind: 'projects' }
  const stream = subscribe(hub, [topic])
  try {
    assert.equal((await stream.next()).type, 'subscribed')
    const cursor = hub.cursor
    hub.invalidateProjects()
    const event = await stream.next()
    assert(event.type === 'event')
    assert.deepEqual(event.topic, topic)
    assert.deepEqual(event.payload, { event: 'invalidate' })
    const replay = subscribe(hub, [topic], cursor)
    assert.deepEqual(await replay.next(), event)
    assert.equal((await replay.next()).type, 'subscribed')
    replay.close()
    assert(!isRealtimeTopic({ kind: 'projects', projectId: 'one' }))
  } finally { stream.close(); hub.close() }
})

test('published runtime readiness refreshes snapshots after the HTTP gateway becomes available', async () => {
  const hub = new RealtimeHub()
  hub.registerProject('one')
  const stream = subscribe(hub, [{ kind: 'sessions', projectId: 'one' }, { kind: 'projects' }])
  try {
    await stream.ack()
    hub.projectReady('one')
    assert.deepEqual(await stream.next(), { type: 'topic-reset', reason: 'project-restored', cursor: hub.cursor,
      topics: [{ kind: 'sessions', projectId: 'one' }], unavailable: [] })
  } finally { stream.close(); hub.close() }
})

test('ordered replay excludes already consumed cursor and isolates projects', async () => {
  const hub = new RealtimeHub()
  const one = hub.registerProject('one')
  const two = hub.registerProject('two')
  const cursor = hub.cursor
  one.chat('web:chat', { content: 'a' }, 'request-a')
  const first = hub.cursor
  two.chat('web:chat', { content: 'foreign' })
  one.chat('web:chat', { content: 'b' }, 'request-b')
  try {
    const replay = subscribe(hub, [chat()], cursor)
    const a = await replay.next()
    const b = await replay.next()
    assert.equal(a.type, 'event')
    assert.equal(b.type, 'event')
    if (a.type !== 'event' || b.type !== 'event') throw new Error('Expected events')
    assert.equal(a.requestId, 'request-a')
    assert.equal(b.requestId, 'request-b')
    assert.deepEqual(b.payload, { content: 'b' })
    assert.equal((await replay.next()).type, 'subscribed')
    replay.close()
    const duplicate = subscribe(hub, [chat()], first)
    assert.deepEqual(await duplicate.next(), b)
    assert.equal((await duplicate.next()).type, 'subscribed')
    duplicate.close()
  } finally { hub.close() }
})

test('unavailable catalog projects do not break healthy topics and recover on the same feed', async () => {
  const hub = new RealtimeHub({ projectExists: id => ['one', 'two'].includes(id), telemetryMs: 5 })
  const one = hub.registerProject('one')
  const selected: RealtimeTopic[] = [chat('one'), chat('two'), { kind: 'logs', projectId: 'two' }]
  const stream = subscribe(hub, selected)
  try {
    assert.deepEqual((await stream.ack()).added.filter(entry => entry.unavailable).map(entry => entry.topic), selected.slice(1))
    one.chat('web:chat', { content: 'healthy' })
    const healthy = await stream.next()
    assert.equal(healthy.type, 'event')
    assert(healthy.type === 'event' && healthy.topic.projectId === 'one')
    let latest = 0
    const two = hub.registerProject('two', {
      latest: () => latest,
      query: (_kind, after) => latest > after ? [{ id: latest }] : [],
    })
    assert.deepEqual(await stream.next(), { type: 'topic-reset', cursor: hub.cursor, reason: 'project-restored', topics: selected.slice(1), unavailable: [] })
    two.chat('web:chat', { content: 'recovered' })
    const recovered = await stream.next()
    assert(recovered.type === 'event' && recovered.topic.projectId === 'two')
    latest++
    const log = await Promise.race([stream.next(), delay(1000).then(() => { throw new Error('Restored telemetry did not start') })])
    assert(log.type === 'event' && log.topic.kind === 'logs')
    two.close()
    assert.deepEqual(await stream.next(), { type: 'topic-reset', cursor: hub.cursor, reason: 'project-removed', topics: selected.slice(1), unavailable: selected.slice(1) })
    one.chat('web:chat', { content: 'still healthy' })
    assert.equal((await stream.next()).type, 'event')
    assert.equal(hub.stats.clients, 1)
    stream.subscribe([...selected, chat('unknown')])
    assert.deepEqual((await stream.ack()).rejected, [chat('unknown')])
  } finally { stream.close(); hub.close() }
})

test('I/O uses a project-scoped invalidation topic without media or chat delivery', async () => {
  const hub = new RealtimeHub()
  const one = hub.registerProject('one')
  const two = hub.registerProject('two')
  const cursor = hub.cursor
  one.invalidateIo?.('run-one')
  two.invalidateIo?.('run-two')
  const stream = subscribe(hub, [{ kind: 'io', projectId: 'one' }], cursor)
  try {
    const event = await stream.next()
    assert.equal(event.type, 'event')
    if (event.type !== 'event') throw new Error('Expected I/O event')
    assert.deepEqual(event.topic, { kind: 'io', projectId: 'one' })
    assert.deepEqual(event.payload, { event: 'invalidate', runId: 'run-one' })
    assert.equal((await stream.next()).type, 'subscribed')
    const chatStream = subscribe(hub, [chat('one')], cursor)
    assert.equal((await chatStream.next()).type, 'subscribed')
    chatStream.close()
  } finally { stream.close(); hub.close() }
})

test('expired, restarted, absent and invalid cursors give explicit ACK reset reasons', async () => {
  const hub = new RealtimeHub({ journalCount: 2 })
  const publisher = hub.registerProject('one')
  const old = hub.cursor
  for (let i = 0; i < 5; i++) publisher.chat('web:chat', { i })
  try {
    assert.equal(hub.stats.journalCount, 2)
    for (const [cursor, reason] of [[old, 'expired'], ['restart:0', 'epoch'], [undefined, 'initial'], ['bad', 'invalid'], [hub.cursor.replace(/:\d+$/, ':999'), 'invalid']] as const) {
      const stream = subscribe(hub, [chat()], cursor)
      const ack = await stream.ack()
      assert.equal(ack.cursor, hub.cursor)
      assert.deepEqual(ack.added, [{ topic: chat(), reason }])
      stream.close()
    }
  } finally { hub.close() }
})

test('journal bounds both count and encoded bytes, including oversized individual events', () => {
  const hub = new RealtimeHub({ journalBytes: 450, journalCount: 3 })
  const publisher = hub.registerProject('one')
  for (let i = 0; i < 10; i++) publisher.chat('web:chat', { i, text: '界'.repeat(40) })
  assert.ok(hub.stats.journalBytes <= 450)
  assert.ok(hub.stats.journalCount <= 3)
  publisher.chat('web:chat', { text: 'x'.repeat(1000) })
  assert.equal(hub.stats.journalBytes, 0)
  assert.equal(hub.stats.journalCount, 0)
  hub.close()
})

test('cancellation, shutdown and slow consumers release connections at the UTF-8 queue boundary', async () => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ clientBytes: 1024, diagnostic: value => diagnostics.push(value) })
  const publisher = hub.registerProject('one')
  const slow = subscribe(hub, [chat()])
  await slow.ack()
  const payload = { text: '界'.repeat(120) }
  publisher.chat('web:chat', payload)
  const event = await slow.next()
  const size = Buffer.byteLength(JSON.stringify(event))
  assert.equal(hub.stats.journalBytes, size)
  slow.bufferedAmount = 1024 - size
  publisher.chat('web:chat', payload)
  assert.equal((await slow.next()).type, 'event')
  slow.bufferedAmount++
  publisher.chat('web:chat', payload)
  assert.equal(slow.closeCode, 1006)
  assert.equal(hub.stats.clients, 0)
  assert.deepEqual(diagnostics, ['slow-client-disconnected'])
  const stream = subscribe(hub, [chat()])
  await stream.ack()
  hub.close()
  assert.equal(stream.closeCode, 1012)
  assert.equal(hub.stats.clients, 0)
})

test('removed project leases cannot publish late events or contaminate replacement runtimes', async () => {
  const hub = new RealtimeHub()
  const old = hub.registerProject('one')
  const two = hub.registerProject('two')
  const removed = subscribe(hub, [chat()])
  await removed.ack()
  old.chat('web:chat', { content: 'before' })
  await removed.next()
  old.close()
  assert.deepEqual(await removed.next(), { type: 'topic-reset', cursor: hub.cursor, reason: 'project-removed', topics: [chat()], unavailable: [chat()] })
  assert.equal(removed.closeCode, undefined)
  const replacement = hub.registerProject('one')
  const cursor = hub.cursor
  old.chat('web:chat', { content: 'late' })
  old.close()
  assert.equal(hub.cursor, cursor)
  replacement.chat('web:chat', { content: 'new' })
  two.chat('web:chat', { content: 'two' })
  const stream = subscribe(hub, [chat()], cursor)
  const event = await stream.next()
  assert.equal(event.type, 'event')
  if (event.type === 'event') assert.deepEqual(event.payload, { content: 'new' })
  assert.equal((await stream.next()).type, 'subscribed')
  stream.close()
  hub.close()
})

test('telemetry tails only requested kinds, share polling, and stop after final unsubscribe', async () => {
  const hub = new RealtimeHub({ telemetryMs: 5 })
  let queries = 0
  let latest = 1
  hub.registerProject('one', {
    latest: kind => { assert.equal(kind, 'logs'); return latest },
    query: (kind, afterId) => {
      assert.equal(kind, 'logs')
      queries++
      return afterId < latest ? [{ id: latest }] : []
    },
  })
  await delay(20)
  assert.equal(queries, 0)
  const topic: RealtimeTopic = { kind: 'logs', projectId: 'one' }
  const a = subscribe(hub, [topic])
  const b = subscribe(hub, [topic])
  await a.ack(); await b.ack()
  latest = 2
  const [eventA, eventB] = await Promise.all([a.next(), b.next(), delay(20)])
  assert.deepEqual(eventA, eventB)
  assert.equal(hub.stats.journalCount, 1)
  a.close()
  b.close()
  const stoppedAt = queries
  await delay(20)
  assert.equal(queries, stoppedAt)
  hub.close()
})

test('telemetry query failures disconnect affected subscribers and recover with an explicit reset', async () => {
  const diagnostics: string[] = []
  const hub = new RealtimeHub({ telemetryMs: 5, diagnostic: reason => diagnostics.push(reason) })
  let fail = false
  let latest = 0
  hub.registerProject('one', {
    latest: () => latest,
    query: (_kind, afterId) => {
      if (fail) throw new Error('Synthetic store failure')
      return latest > afterId ? [{ id: latest }] : []
    },
  })
  const logs: RealtimeTopic = { kind: 'logs', projectId: 'one' }
  const a = subscribe(hub, [logs])
  const b = subscribe(hub, [logs])
  const unaffected = subscribe(hub, [chat()])
  try {
    for (const stream of [a, b, unaffected]) { await stream.ack() }
    const cursor = hub.cursor
    fail = true
    await delay(20)
    assert.equal(a.closeCode, 1006)
    assert.equal(b.closeCode, 1006)
    assert.equal(hub.stats.clients, 1, 'Unrelated chat-only connection remains open')
    assert.deepEqual(diagnostics, ['telemetry-query-failed'], 'Failed tail stops instead of logging forever')
    fail = false
    latest = 1
    const recovered = subscribe(hub, [logs], cursor)
    try {
      assert.notEqual(hub.cursor, cursor, 'restarted telemetry tails establish a fresh replay boundary')
      assert.deepEqual((await recovered.ack()).added, [{ topic: logs, reason: 'expired' }])
      latest = 2
      const [event] = await Promise.all([recovered.next(), delay(20)])
      assert.equal(event.type, 'event')
      if (event.type === 'event') assert.deepEqual(event.payload, { id: 2 })
    } finally { recovered.close() }
  } finally { unaffected.close(); hub.close() }
})

test('invalid internal publication topics throw rather than silently losing events', () => {
  const hub = new RealtimeHub()
  const publisher = hub.registerProject('one')
  const cursor = hub.cursor
  assert.throws(() => publisher.chat('', { content: 'invalid' }), /Invalid realtime publication topic/)
  assert.throws(() => publisher.chat('x'.repeat(513), {}), /Invalid realtime publication topic/)
  assert.equal(hub.cursor, cursor)
  assert.equal(hub.stats.journalCount, 0)
  hub.close()
})

test('admission-only send delivers chat output once with no legacy connection and preserves request correlation', async () => {
  const bus = new Bus()
  const hub = new RealtimeHub()
  const realtime = hub.registerProject('one')
  const channel = new WebChannel(bus, { authorize: () => true, workspace: '.', realtime })
  const app = new Hono()
  channel.setReceiver(async message => {
    bus.emit('message.outbound', {
      channel: 'web', chatId: message.chatId, replyTo: message.messageId,
      event: 'response', content: 'accepted output', done: true,
    })
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })

  await channel.start(app)
  const stream = subscribe(hub, [chat()])
  try {
    await stream.ack()
    const response = await app.request('/api/chat/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: 'chat', content: 'fixture', stream: false }),
    })
    assert.equal(response.status, 200)
    const admitted = await response.json() as { requestId: string; chatId: string }
    const event = await stream.next()
    assert.equal(event.type, 'event')
    if (event.type !== 'event') throw new Error('Expected output')
    assert.equal(event.requestId, admitted.requestId)
    assert.deepEqual(event.payload, { event: 'response', content: 'accepted output', done: true })
    assert.equal(hub.stats.journalCount, 1)
    bus.emit('session.message.appended', {
      sessionId: 'web:chat', physicalSessionId: 'physical',
      message: { role: 'user', content: '<event type="background" />' },
    })
    const background = await stream.next()
    assert.equal(background.type, 'event')
    if (background.type === 'event') assert.equal((background.payload as { event: string }).event, 'session_message')
  } finally {
    stream.close()
    await channel.stop()
    hub.close()
    bus.stopAll()
  }
})

test('observable heartbeat follows readiness without advancing replay sequence', async () => {
  const hub = new RealtimeHub({ heartbeatMs: 5 })
  hub.registerProject('one')
  const stream = subscribe(hub, [chat()])
  try {
    await stream.ack()
    const cursor = hub.cursor
    const [heartbeat] = await Promise.all([stream.next(), delay(10)])
    assert.deepEqual(heartbeat, { type: 'heartbeat', cursor })
    assert.equal(hub.cursor, cursor)
    assert.equal(hub.stats.journalCount, 0)
    stream.close()
    assert.equal(hub.stats.clients, 0)
  } finally { stream.close(); hub.close() }
})

test('explicit completed, failed and cancelled terminal facts retain input correlation and stop on channel cleanup', async () => {
  const hub = new RealtimeHub()
  const bus = new Bus()
  const channel = new WebChannel(bus, { authorize: () => true, realtime: hub.registerProject('one') })
  const stream = subscribe(hub, [chat()])
  try {
    await stream.ack()
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      const fact = {
        sessionId: 'web:chat', turnId: `turn-${status}`, inputId: `request-${status}`,
        source: { kind: 'user' as const, sender: { channel: 'web', senderId: 'fixture', chatId: 'chat', messageId: `request-${status}` } },
        status, content: 'Persisted content is intentionally not streamed again',
      }
      bus.emit('session.turn.finished', { ...fact, sessionId: 'other:chat' })
      bus.emit('session.turn.finished', fact)
      const event = await stream.next()
      assert.equal(event.type, 'event')
      if (event.type !== 'event') throw new Error('Expected terminal event')
      assert.equal(event.requestId, fact.inputId)
      assert.deepEqual(event.payload, { event: 'turn_finished', done: true, status, turnId: fact.turnId })
    }
    await channel.stop()
    const cursor = hub.cursor
    bus.emit('session.turn.finished', {
      sessionId: 'web:chat', turnId: 'late', inputId: 'late',
      source: { kind: 'user', sender: { channel: 'web', senderId: 'fixture', chatId: 'chat', messageId: 'late' } },
      status: 'completed', content: '',
    })
    assert.equal(hub.cursor, cursor)
  } finally { await channel.stop(); stream.close(); hub.close(); bus.stopAll() }
})

test('per-topic resume cursors replay only unconsumed events on the same socket', async () => {
  const hub = new RealtimeHub()
  const publisher = hub.registerProject('one')
  const before = hub.cursor
  publisher.chat('web:chat', { content: 'once' })
  const socket = subscribe(hub, [chat()], hub.cursor)
  try {
    assert.deepEqual((await socket.ack()).added, [{ topic: chat() }])
    socket.subscribe([])
    assert.deepEqual((await socket.ack()).removed, [chat()])
    socket.subscribe([chat()], before)
    assert.equal((await socket.next()).type, 'event')
    assert.deepEqual((await socket.ack()).added, [{ topic: chat() }])
  } finally { hub.close() }
})

test('retired chat streams return an explicit error and background output only uses the hub', async () => {
  const hub = new RealtimeHub()
  const bus = new Bus()
  const channel = new WebChannel(bus, { authorize: () => true, realtime: hub.registerProject('one') })
  const app = new Hono()
  await channel.start(app)
  const legacy = await app.request('/api/chat/events?chatId=chat')
  assert.equal(legacy.status, 410)
  assert.equal((await legacy.json()).error, 'stream_retired')
  assert.equal(hub.stats.clients, 0)
  const stream = subscribe(hub, [chat()])
  try {
    await stream.ack()
    bus.emit('message.outbound', { channel: 'web', chatId: 'other', event: 'response', content: 'not subscribed', done: true })
    bus.emit('message.outbound', { channel: 'web', chatId: 'chat', event: 'response', content: 'shared', done: true })
    const event = await stream.next()
    assert.equal(event.type, 'event')
    if (event.type === 'event') assert.equal((event.payload as { content: string }).content, 'shared')
    assert.equal(hub.stats.journalCount, 2)
  } finally {
    stream.close()
    await channel.stop()
    hub.close()
  }
})

test('resource invalidations are minimal, project isolated, replayable and lease scoped', async () => {
  const hub = new RealtimeHub()
  const one = hub.registerProject('one'), two = hub.registerProject('two')
  const topic: RealtimeTopic = { kind: 'resources', projectId: 'one' }
  assert(isRealtimeTopic(topic))
  const cursor = hub.cursor
  two.invalidateResource!('interactions')
  one.invalidateResource!('interactions')
  one.invalidateResource!('service-groups')
  const stream = subscribe(hub, [topic], cursor)
  try {
    for (const resource of ['interactions', 'service-groups']) {
      const event = await stream.next()
      assert.equal(event.type, 'event')
      if (event.type !== 'event') throw new Error('Expected event')
      assert.deepEqual(event.topic, topic)
      assert.deepEqual(event.payload, { event: 'invalidate', resource })
    }
    assert.equal((await stream.next()).type, 'subscribed')
    one.close()
    const closedCursor = hub.cursor
    one.invalidateResource!('interactions')
    assert.equal(hub.cursor, closedCursor)
  } finally { stream.close(); hub.close() }
})

test('automation resource notifications are project scoped and closed publisher leases cannot publish', async () => {
  const hub = new RealtimeHub()
  const one = hub.registerProject('one')
  const two = hub.registerProject('two')
  const stream = subscribe(hub, [{ kind: 'resources', projectId: 'one' }])
  try {
    await stream.ack()
    two.invalidateResource?.('automations')
    one.invalidateResource?.('automations')
    const event = await stream.next()
    assert.equal(event.type, 'event')
    if (event.type === 'event') {
      assert.deepEqual(event.topic, { kind: 'resources', projectId: 'one' })
      assert.deepEqual(event.payload, { event: 'invalidate', resource: 'automations' })
    }
    two.close()
    const cursor = hub.cursor
    two.invalidateResource?.('automations')
    assert.equal(hub.cursor, cursor)
  } finally { stream.close(); hub.close() }
})

test('deferred socket does not read pending leases and shutdown discards unpromoted leases', async () => {
  const hub = new RealtimeHub({ deferProjectReady: true })
  let reads = 0
  const register = (id: string) => hub.registerProject(id, undefined, undefined, undefined, undefined, () => { reads++; return undefined })
  register('one')
  const pending = register('two')
  const stream = subscribe(hub, [chat()])
  try {
    assert.deepEqual((await stream.ack()).added, [{ topic: chat(), reason: 'initial', unavailable: true }])
    assert.equal(reads, 0)
    const cursor = hub.cursor
    hub.projectReady('one')
    assert.deepEqual(await stream.next(), { type: 'topic-reset', cursor, reason: 'project-restored', topics: [chat()], unavailable: [] })
    stream.subscribe([])
    await stream.ack()
    stream.subscribe([chat()])
    await stream.ack()
    assert.equal((await stream.next()).type, 'event')
    assert.equal(reads, 1)
  } finally { hub.close() }
  hub.projectReady('two')
  pending.invalidateSessions()
  assert.equal(stream.closeCode, 1012)
  assert.deepEqual(hub.stats, { clients: 0, projects: 0, journalCount: 0, journalBytes: 0 })
})
