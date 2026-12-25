import { subscribe } from './test-socket.ts'
import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { test } from 'node:test'
import { Hono } from 'hono'
import WebSocket, { type RawData } from 'ws'
import { serveGateway } from '../gateway/server.ts'
import type { GenerationPreview } from '../shared/generation-preview.ts'
import { RealtimeHub, registerRealtimeRoute } from './hub.ts'

const topic = { kind: 'chat', projectId: 'main', sessionId: 'virtual:task' } as const
const preview = (sequence: number): GenerationPreview => ({
  responseId: 'response', attemptId: 'attempt', turnId: 'turn', sequence, text: 'x'.repeat(sequence), summary: '', startedAt: 1, tools: [],
})
const reset = { event: 'generation', kind: 'reset' }

test('WS task open reads the latest preview after projection churn, streams only to subscribers and reconciles resume', { timeout: 5000 }, async () => {
  const hub = new RealtimeHub({ journalCount: 1 })
  let current: GenerationPreview | undefined = preview(1)
  let reads = 0
  const publisher = hub.registerProject('main', undefined, async () => {
    reads++
    if (reads === 1) advance(2)
    return { data: { chat: { history: [] } } }
  }, undefined, () => {
    advance(3)
    return { runs: [] }
  }, id => id === topic.sessionId ? current : undefined)
  function advance(sequence: number) {
    current = preview(sequence)
    publisher.generation(topic.sessionId, { event: 'generation', kind: 'delta', preview: { ...current, text: 'x' } })
  }
  const app = new Hono()
  let allowed = true
  registerRealtimeRoute(app, hub, { allowDirect: true, authorize: () => true, authorizeTopic: () => allowed })
  const server = serveGateway(app, { host: '127.0.0.1', port: 0 })
  let socket: WebSocket | undefined
  try {
    await server.ready
    async function open() {
      const ws = socket = new WebSocket(`ws://127.0.0.1:${server.addr.port}/api/live/ws`)
      const messages = on(ws, 'message', { signal: AbortSignal.timeout(3500) })
      await once(ws, 'open')
      return async () => JSON.parse(((await messages.next()).value as [RawData])[0].toString())
    }
    // Keep the topic live elsewhere while this socket waits for async reads.
    const observer = subscribe(hub, [topic])
    await observer.ack()
    let read = await open()
    socket!.send(JSON.stringify({ type: 'openConversation', id: 1, conversations: [topic], subscriptions: [
      { topic }, { topic: { kind: 'io-runs', projectId: 'main' }, snapshot: true },
    ] }))
    const ack = await read()
    observer.close()
    assert.equal(reads, 1)
    assert.deepEqual(ack.conversations[0].data, { chat: { history: [] }, generation: preview(3) })
    publisher.generation('other', { event: 'generation', kind: 'reset' })
    advance(4)
    const delta = await read()
    assert.deepEqual(delta.payload, { event: 'generation', kind: 'delta', preview: { ...preview(4), text: 'x' } })
    assert.notEqual(delta.cursor, ack.cursor)
    assert.equal(hub.stats.journalBytes, 0)
    socket!.terminate()
    publisher.chat(topic.sessionId, 'history')
    advance(5)
    read = await open()
    socket!.send(JSON.stringify({ type: 'subscribe', id: 1, subscriptions: [{ topic, cursor: delta.cursor, conversation: true }] }))
    assert.equal((await read()).payload, 'history')
    assert.equal((await read()).type, 'subscribed')
    assert.deepEqual((await read()).payload, { event: 'generation', kind: 'snapshot', preview: preview(5) })
    allowed = false
    advance(6)
    allowed = true
    current = undefined
    publisher.generation(topic.sessionId, { event: 'generation', kind: 'clear', responseId: 'response', attemptId: 'attempt', sequence: 7 })
    assert.equal((await read()).payload.kind, 'clear')
    publisher.generation(topic.sessionId, { event: 'generation', kind: 'snapshot', preview: preview(6) })
    socket!.send(JSON.stringify({ type: 'openConversation', id: 2, conversations: [topic], subscriptions: [{ topic }] }))
    assert.equal((await read()).conversations[0].data.generation, null)
  } finally { socket?.terminate(); hub.close(); await server.shutdown(); await server.finished }
})

test('WS reconciles after membership ACK, never replays cleared previews, and rechecks authorization', async t => {
  const hub = new RealtimeHub({ journalCount: 1 })
  t.after(() => hub.close())
  let current: GenerationPreview | undefined = preview(1)
  const publisher = hub.registerProject('main', undefined, undefined, undefined, undefined, () => current)
  let allowed = true
  const stream = subscribe(hub, [topic])
  assert.deepEqual((await stream.ack()).added, [{ topic, reason: 'initial' }])
  const snapshot = await stream.next()
  assert(snapshot.type === 'event')
  assert.deepEqual(snapshot.payload, { event: 'generation', kind: 'snapshot', preview: current })
  stream.close()
  publisher.chat(topic.sessionId, 'history')
  current = undefined
  publisher.generation(topic.sessionId, { event: 'generation', kind: 'clear', responseId: 'response', attemptId: 'attempt', sequence: 2 })
  const resumed = subscribe(hub, [topic], snapshot.cursor, () => allowed)
  const history = await resumed.next()
  assert(history.type === 'event' && history.payload === 'history')
  await resumed.ack()
  const cleared = await resumed.next()
  assert(cleared.type === 'event')
  assert.deepEqual(cleared.payload, reset)
  allowed = false
  current = preview(3)
  publisher.generation(topic.sessionId, { event: 'generation', kind: 'snapshot', preview: current })
  allowed = true
  publisher.generation(topic.sessionId, { event: 'generation', kind: 'reset' })
  const next = await resumed.next()
  assert(next.type === 'event')
  assert.deepEqual(next.payload, reset)
  resumed.close()
})
