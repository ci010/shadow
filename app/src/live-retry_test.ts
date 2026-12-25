import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { socketFixture } from './live-socket-test-helper.ts'
import { createLiveClient } from './live-client.ts'

function harness(t: TestContext, onReconnecting?: () => void) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sockets: { emit: (type: string, value?: object) => void; acknowledge: () => void }[] = []
  const diagnostics: unknown[] = []
  let tickets = 0
  const client = createLiveClient('https://main.test', {
    ticket: async () => { tickets++; return ['shadow.live.v1', 'secret-ticket'] },
    diagnostic: failure => diagnostics.push(failure),
    status: status => { if (status.phase === 'reconnecting') onReconnecting?.() },
    socket: () => {
      const listeners = new Map<string, EventListener>()
      let id = 0
      const emit = (type: string, value = {}) => listeners.get(type)?.(value as Event)
      sockets.push({ emit, acknowledge: () => emit('message', { data: JSON.stringify({
        type: 'subscribed', id, cursor: 'epoch:0', added: [], removed: [], rejected: [],
      }) }) })
      return { addEventListener: (type, listener) => { listeners.set(type, listener) },
        send: data => { id = JSON.parse(data).id }, close: () => {} }
    },
  })
  client.subscribe({ kind: 'projects' }, { event() {}, reset() {} })
  t.after(() => client.dispose())
  return { client, sockets, diagnostics, tickets: () => tickets,
    async tick(ms: number) { t.mock.timers.tick(ms); await Promise.resolve(); await Promise.resolve() },
    open() { const socket = sockets.at(-1)!; socket.emit('open'); socket.acknowledge(); return socket },
  }
}

test('short acknowledged connections back off to the cap; only sustained readiness resets retries', async t => {
  const h = harness(t)
  await h.tick(0)
  for (const delay of [500, 1000, 2000, 4000, 8000, 10000, 10000]) {
    const socket = h.open()
    await h.tick(800)
    socket.emit('close', { code: 1006, reason: 'secret-reason' })
    const count = h.tickets()
    await h.tick(delay - 1)
    assert.equal(h.tickets(), count)
    await h.tick(1)
    assert.equal(h.tickets(), count + 1)
  }
  const stable = h.open()
  await h.tick(30_000)
  stable.emit('close', { code: 1006 })
  assert.deepEqual(h.diagnostics.at(-1), {
    transport: 'ws', stage: 'stream', code: 'closed', closeCode: 1006, retryAttempt: 1, retryDelayMs: 500,
  })
  assert.ok(!JSON.stringify(h.diagnostics).includes('secret'))
  await h.tick(500)
  h.open()
  h.client.dispose()
  const count = h.tickets()
  await h.tick(60_000)
  assert.equal(h.tickets(), count)
  assert.equal(h.client.isLive(), false)
})

test('subscribe timeout and stale socket events share backoff and disposal cancels scheduled retry', async t => {
  const h = harness(t)
  await h.tick(0)
  const first = h.sockets[0]!
  first.emit('open')
  await h.tick(10_000)
  assert.deepEqual(h.diagnostics.at(-1), {
    transport: 'ws', stage: 'subscribe', code: 'timeout', retryAttempt: 1, retryDelayMs: 500,
  })
  await h.tick(500)
  const second = h.open()
  first.emit('close', { code: 1006 })
  second.emit('error')
  second.emit('close', { code: 1006 })
  assert.deepEqual(h.diagnostics.at(-1), {
    transport: 'ws', stage: 'stream', code: 'closed', closeCode: 1006, retryAttempt: 2, retryDelayMs: 1000,
  })
  const count = h.tickets()
  h.client.dispose()
  await h.tick(60_000)
  assert.equal(h.tickets(), count)
  assert.equal(h.diagnostics.length, 2)
})

test('synchronous status subscribers cannot bypass or duplicate the reconnect deadline', async t => {
  let added = false
  const h = harness(t, () => {
    if (added) return
    added = true
    h.client.subscribe({ kind: 'resources', projectId: 'default' }, { event() {}, reset() {} })
  })
  await h.tick(0)
  h.open().emit('close', { code: 1006 })
  assert.equal(added, true)
  await h.tick(0)
  assert.equal(h.tickets(), 1)
  await h.tick(499)
  assert.equal(h.tickets(), 1)
  await h.tick(1)
  assert.equal(h.tickets(), 2)
  h.open()
  await h.tick(1000)
  assert.equal(h.tickets(), 2)
})

for (const failure of ['ticket-failed', 'timeout'] as const) {
  test(`first ${failure} backs off before requesting a fresh ticket; stale results cannot open sockets`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const wire = socketFixture()
    const pending = Promise.withResolvers<string[]>()
    const diagnostics: unknown[] = []
    const signals: AbortSignal[] = []
    const client = createLiveClient('https://fixture.test', {
      ...wire.options,
      async ticket(_url, signal) {
        signals.push(signal)
        if (signals.length === 1) return failure === 'timeout' ? pending.promise : undefined
        if (signals.length === 2) throw new Error('private ticket failure')
        return ['fixture']
      },
      diagnostic: failure => diagnostics.push(failure),
    })
    t.after(() => client.dispose())
    const observer = { event() {}, reset() {} }
    const first = client.subscribe({ kind: 'projects' }, observer)
    t.mock.timers.tick(0); await Promise.resolve()
    if (failure === 'timeout') {
      t.mock.timers.tick(2999)
      assert.equal(signals[0].aborted, false)
      t.mock.timers.tick(1)
      assert.equal(signals[0].aborted, true)
      pending.resolve(['stale']); await Promise.resolve(); await Promise.resolve()
    }
    const second = client.subscribe({ kind: 'resources', projectId: 'p' }, observer)
    t.mock.timers.tick(499)
    assert.equal(signals.length, 1)
    t.mock.timers.tick(1); await Promise.resolve()
    t.mock.timers.tick(999)
    assert.equal(signals.length, 2)
    assert.equal(wire.sockets.length, 0)
    assert.deepEqual(diagnostics, [
      { transport: 'ws', stage: 'ticket', code: failure, retryAttempt: 1, retryDelayMs: 500 },
      { transport: 'ws', stage: 'ticket', code: 'ticket-failed', retryAttempt: 2, retryDelayMs: 1000 },
    ])
    t.mock.timers.tick(1)
    const socket = await wire.open()
    assert.equal(socket.topics.length, 2)
    socket.ack()
    await Promise.all([first.ready(), second.ready()])
    assert.equal(signals.length, 3)
    assert.equal(wire.sockets.length, 1)
  })
}

test('suspend cancels a ticket synchronously and retry cannot bypass suspension or disposal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wire = socketFixture()
  const signals: AbortSignal[] = []
  const pending = Promise.withResolvers<string[]>()
  const client = createLiveClient('https://fixture.test', {
    ...wire.options,
    ticket(_url, signal) { signals.push(signal); return pending.promise },
  })
  t.after(() => client.dispose())
  const sub = client.subscribe({ kind: 'projects' }, { event() {}, reset() {} })
  t.mock.timers.tick(0)
  const stale = assert.rejects(sub.ready(), { name: 'AbortError' })
  client.suspend()
  await stale
  await assert.rejects(sub.ready(), { name: 'AbortError' })
  assert.equal(signals[0].aborted, true)
  pending.resolve(['fixture'])
  client.retry()
  await Promise.resolve()
  t.mock.timers.tick(60_000)
  assert.equal(signals.length, 1)
  assert.equal(wire.sockets.length, 0)
  client.resume(); client.resume()
  t.mock.timers.tick(0)
  const socket = await wire.open()
  socket.ack()
  await sub.ready()
  assert.equal(signals.length, 2)
  socket.disconnect()
  client.suspend()
  t.mock.timers.tick(60_000)
  assert.equal(signals.length, 2)
  client.dispose(); client.resume()
  t.mock.timers.tick(60_000)
  assert.equal(signals.length, 2)
})

test('resume reauthorizes retained observers with fresh snapshots and no old cursors', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wire = socketFixture()
  const client = createLiveClient('https://fixture.test', wire.options)
  t.after(() => client.dispose())
  const snapshots: unknown[] = []
  const chat = { kind: 'chat', projectId: 'p', sessionId: 'one' } as const
  const folders = { kind: 'folders', projectId: 'p' } as const
  const observer = { event() {}, reset() {} }
  const anchor = client.subscribe({ kind: 'projects' }, observer)
  const capabilities = { projectionSnapshots: true, conversationOpen: true }
  t.mock.timers.tick(0)
  const first = await wire.open()
  first.ack(capabilities)
  await anchor.ready()
  const conversation = client.subscribe(chat, { ...observer, conversationSnapshot: value => snapshots.push(value) })
  const projection = client.subscribe(folders, { ...observer, projectionSnapshot: value => snapshots.push(value) })
  t.mock.timers.tick(0)
  first.ack({ ...capabilities, cursor: 'fixture:8', conversations: [{ topic: chat, data: 'old chat' }], projections: [{ topic: folders, snapshot: 'old folders' }] })
  await Promise.all([conversation.ready(), projection.ready()])
  client.suspend()
  assert.equal(first.closed, true)
  assert.equal(client.isLive(), false)
  anchor.close()
  first.disconnect()
  t.mock.timers.tick(60_000)
  assert.equal(wire.sockets.length, 1)
  client.resume()
  t.mock.timers.tick(0)
  const second = await wire.open()
  assert.notEqual(second, first)
  assert.ok(second.command.subscriptions.every(entry => !entry.cursor && !entry.conversation && entry.topic.kind !== 'projects'))
  second.ack({ ...capabilities, added: second.topics.map(topic => ({ topic, reason: 'initial' })) })
  assert.equal(second.sent.length, 2)
  assert.ok(second.command.subscriptions.some(entry => entry.topic.kind === 'folders' && entry.snapshot))
  second.ack({ ...capabilities, conversations: [{ topic: chat, data: 'new chat' }], projections: [{ topic: folders, snapshot: 'new folders' }] })
  await Promise.all([conversation.ready(), projection.ready()])
  assert.deepEqual(snapshots, ['old chat', 'old folders', 'new chat', 'new folders'])
})

test('default ticket acquisition uses the installed fetch and never upgrades with an invalid proof', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wire = socketFixture()
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const proof = 'ticket.00000000-0000-4000-8000-000000000000'
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return Response.json({ protocol: 'shadow.live.v1', proof: calls.length === 1 ? 'invalid' : proof })
  })
  const offered: string[][] = []
  const client = createLiveClient('https://fixture.test/projects/p', {
    diagnostic() {},
    socket(url, protocols) { offered.push(protocols); return wire.options.socket(url) },
  })
  t.after(() => client.dispose())
  const subscription = client.subscribe({ kind: 'projects' }, { event() {}, reset() {} })
  t.mock.timers.tick(0); await new Promise<void>(resolve => setImmediate(resolve))
  const { url, init } = calls[0]
  assert.equal(url, 'https://fixture.test/api/live/ws')
  assert.equal(init?.method, 'POST')
  assert.equal(init?.credentials, 'same-origin')
  assert.equal(init?.cache, 'no-store')
  assert.equal(init?.redirect, 'error')
  t.mock.timers.tick(499)
  assert.equal(calls.length, 1)
  assert.deepEqual(offered, [])
  t.mock.timers.tick(1); await new Promise<void>(resolve => setImmediate(resolve))
  const socket = await wire.open()
  assert.equal(socket.url, 'wss://fixture.test/api/live/ws')
  assert.deepEqual(offered, [['shadow.live.v1', proof]])
  socket.ack()
  await subscription.ready()
})

for (const phase of ['ticket', 'backoff'] as const) {
  test(`closing the last observer during ${phase} cancels connection work and returns to idle`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const wire = socketFixture()
    const pending = Promise.withResolvers<string[]>()
    const signals: AbortSignal[] = []
    const statuses: string[] = []
    const client = createLiveClient('https://fixture.test', {
      ...wire.options,
      status: status => statuses.push(status.phase),
      async ticket(_url, signal) {
        signals.push(signal)
        if (signals.length === 1) return phase === 'ticket' ? pending.promise : undefined
        return ['fixture']
      },
    })
    t.after(() => client.dispose())
    const observer = { event() {}, reset() {} }
    const sub = client.subscribe({ kind: 'projects' }, observer)
    t.mock.timers.tick(0); await Promise.resolve()
    if (phase === 'backoff') assert.equal(statuses.at(-1), 'reconnecting')
    sub.close()
    if (phase === 'ticket') assert.equal(signals[0].aborted, true)
    assert.equal(statuses.at(-1), 'idle')
    pending.resolve(['stale']); await Promise.resolve(); await Promise.resolve()
    t.mock.timers.tick(60_000)
    assert.equal(signals.length, 1)
    assert.equal(wire.sockets.length, 0)
    const next = client.subscribe({ kind: 'projects' }, observer)
    t.mock.timers.tick(0)
    const socket = await wire.open()
    assert.equal(statuses.at(-1), 'connecting')
    socket.ack()
    await next.ready()
  })
}

test('manual retry waits for openConversation after the new capability acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wire = socketFixture()
  const client = createLiveClient('https://fixture.test', wire.options)
  t.after(() => client.dispose())
  const snapshots: unknown[] = []
  const topic = { kind: 'chat', projectId: 'p', sessionId: 'one' } as const
  const observer = { event() {}, reset() {} }
  const anchor = client.subscribe({ kind: 'projects' }, observer)
  t.mock.timers.tick(0)
  const first = await wire.open()
  first.ack({ conversationOpen: true })
  await anchor.ready()
  const chat = client.subscribe(topic, { ...observer, conversationSnapshot: data => snapshots.push(data) })
  t.mock.timers.tick(0)
  first.ack({ conversationOpen: true, conversations: [{ topic, data: 'before' }] })
  await chat.ready()
  client.retry()
  let ready = false
  const waiting = chat.ready().then(() => { ready = true })
  t.mock.timers.tick(0)
  const next = await wire.open()
  next.ack({ conversationOpen: true })
  await Promise.resolve()
  assert.equal(ready, false)
  assert.equal(next.command.type, 'openConversation')
  next.ack({ conversationOpen: true, conversations: [{ topic, data: 'after' }] })
  await waiting
  assert.deepEqual(snapshots, ['before', 'after'])
})
