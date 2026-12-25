import { Hono } from 'hono'
import { getRequestListener } from '@hono/node-server'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { WebSocket } from 'ws'
import { gatewayWebSockets, normalizeGatewayUpgradeRequest } from '../../../src/gateway/websocket.ts'
import { realtimeTopicKey, type RealtimeTopic } from '../../../src/realtime/protocol.ts'
import type { RealtimeSubscriptionAck } from '../../../src/realtime/subscription.ts'
import { RealtimeHub, registerRealtimeRoute, REALTIME_SOCKET_PATH, type RealtimePublisher } from '../../../src/realtime/hub.ts'

type Row = { id: number } & Record<string, unknown>
type ChatPayload = {
  event?: 'response' | 'tool_call' | 'tool_result' | 'session_message' | 'turn_finished'
  content?: string
  done?: boolean
  toolCallId?: string
  toolName?: string
  toolCall?: { name: string; arguments: unknown }
  message?: Record<string, unknown>
}

/** Real transport and replay journal with disposable, in-memory telemetry. */
export class LiveFixture {
  readonly rows: Record<'logs' | 'spans', Row[]> = { logs: [], spans: [] }
  readonly sockets = new Set<WebSocket>()
  readonly resets: string[] = []
  readonly errors: string[] = []
  readonly diagnostics: string[] = []
  readonly connections: Array<{ topics: RealtimeTopic[]; closed: boolean }> = []
  readonly histories = new Map<string, Record<string, unknown>[]>()
  readonly activeRequests = new Map<string, string>()
  private readonly pending = new Map<string, { content: string; timestamp: string }>()
  private readonly toolCalls = new Map<string, string>()
  private nextRequest = 0
  private nextTool = 0
  hub!: RealtimeHub
  publisher!: RealtimePublisher
  other!: RealtimePublisher
  private readonly api = new Hono()
  private readonly listener = getRequestListener(this.api.fetch)

  constructor() {
    this.restart()
    this.api.use('*', async (context, next) => {
      normalizeGatewayUpgradeRequest(context)
      await next()
    })
    // Keep the server and upgrade adapter stable across synthetic Main restarts.
    registerRealtimeRoute(this.api, {
      connectSocket: (socket, authorize, owner) => {
        this.observe(socket)
        this.hub.connectSocket(socket, authorize, owner)
      },
    }, { authorize: () => true, authorizeTopic: () => true })
  }

  socketUrl = ''

  attach(server: Server) {
    gatewayWebSockets(this.api).injectWebSocket(server)
    server.once('listening', () => {
      const address = server.address()
      if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('Expected loopback fixture')
      this.socketUrl = `ws://127.0.0.1:${address.port}${REALTIME_SOCKET_PATH}`
    })
  }

  allowsRequest(url: string, origin: string) {
    return url.startsWith(origin + '/') || url === this.socketUrl
  }

  get activeTopics() {
    return this.connections.flatMap(connection => connection.closed ? [] : connection.topics)
  }

  hasChat(sessionId: string) {
    return this.activeTopics.some(topic => topic.kind === 'chat' && topic.projectId === 'default' && topic.sessionId === sessionId)
  }

  private observe(socket: WebSocket) {
    const connection = { topics: [] as RealtimeTopic[], closed: false }
    this.connections.push(connection)
    this.sockets.add(socket)
    socket.once('close', () => { connection.closed = true; this.sockets.delete(socket) })
    // Inspect real ACKs for reconnect assertions without changing frames or send options.
    socket.send = new Proxy(socket.send, {
      apply: (send, target, args) => {
        const frame = JSON.parse(String(args[0]))
        if (frame.type === 'subscribed') {
          // Membership changes only on ACK, not when a client requests a topic.
          const ack = frame as RealtimeSubscriptionAck
          const removed = new Set(ack.removed.map(realtimeTopicKey))
          connection.topics = connection.topics.filter(topic => !removed.has(realtimeTopicKey(topic)))
          for (const { topic, reason } of ack.added) {
            connection.topics.push(topic)
            if (reason) this.resets.push(reason)
          }
        } else if (frame.type === 'topic-reset') this.resets.push(frame.reason)
        return Reflect.apply(send, target, args)
      },
    })
  }

  restart() {
    this.hub?.close()
    this.hub = new RealtimeHub({ journalCount: 32, heartbeatMs: 1000, telemetryMs: 50, diagnostic: message => this.diagnostics.push(message) })
    this.publisher = this.hub.registerProject('default', {
      latest: kind => this.rows[kind].at(-1)?.id ?? 0,
      query: (kind, afterId, limit) => this.rows[kind].filter(row => row.id > afterId).slice(0, limit),
    })
    this.other = this.hub.registerProject('other')
  }

  disconnect() { for (const socket of this.sockets) socket.terminate() }

  close() {
    this.hub.close()
    this.disconnect()
    this.activeRequests.clear()
    this.pending.clear()
  }

  admit(chatId: string) {
    const requestId = `fixture-request-${++this.nextRequest}`
    this.activeRequests.set(`web:${chatId}`, requestId)
    this.publisher.invalidateSessions(`web:${chatId}`)
    return { requestId, chatId }
  }

  history(sessionId: string) {
    let history = this.histories.get(sessionId)
    if (!history) this.histories.set(sessionId, history = [])
    return history
  }

  /** Persist the same synthetic output returned by subsequent history snapshots. */
  chat(sessionId: string, payload: ChatPayload, requestId = this.activeRequests.get(sessionId)) {
    const history = this.history(sessionId)
    const flush = () => {
      const pending = this.pending.get(sessionId)
      if (pending) history.push({ role: 'assistant', ...pending })
      this.pending.delete(sessionId)
    }
    if (payload.event === 'tool_call') {
      flush()
      const id = payload.toolCallId ?? `fixture-tool-${++this.nextTool}`
      this.toolCalls.set(sessionId, id)
      payload = { ...payload, toolCallId: id }
      history.push({ role: 'assistant', content: '', timestamp: new Date().toISOString(), tool_calls: [{
        id, type: 'function', function: { name: payload.toolCall?.name ?? payload.toolName, arguments: JSON.stringify(payload.toolCall?.arguments ?? {}) },
      }] })
    } else if (payload.event === 'tool_result') {
      payload = { ...payload, toolCallId: payload.toolCallId ?? this.toolCalls.get(sessionId) }
      history.push({ role: 'tool', tool_call_id: payload.toolCallId, name: payload.toolName, content: payload.content ?? '', timestamp: new Date().toISOString() })
    } else if (payload.event === 'session_message') {
      flush()
      if (payload.message) history.push(payload.message)
    } else if (payload.content) {
      const pending = this.pending.get(sessionId) ?? { content: '', timestamp: new Date().toISOString() }
      pending.content += payload.content
      this.pending.set(sessionId, pending)
    }
    if (payload.done) flush()
    this.publisher.chat(sessionId, payload, requestId)
  }

  finish(sessionId: string, status: 'completed' | 'failed' | 'cancelled' = 'completed') {
    const requestId = this.activeRequests.get(sessionId)
    this.chat(sessionId, { event: 'response', done: true }, requestId)
    this.activeRequests.delete(sessionId)
    this.publisher.chat(sessionId, { event: 'turn_finished', done: true, status, turnId: `turn-${requestId ?? ++this.nextRequest}` }, requestId)
    this.publisher.invalidateSessions(sessionId)
  }

  handle(request: IncomingMessage, response: ServerResponse): boolean {
    const url = new URL(request.url!, 'http://127.0.0.1')
    const path = url.pathname.replace(/^\/projects\/[^/]+(?=\/)/, '')
    const idleIo = request.method === 'GET' && path === '/api/io/runs'
      ? { runs: [] }
      : request.method === 'POST' && (path === '/api/io/clients' || /^\/api\/io\/clients\/[^/]+\/heartbeat$/.test(path))
        ? { clientToken: 'synthetic-idle-client', ok: true } : undefined
    if (idleIo) {
      request.resume()
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(idleIo))
      return true
    }
    if (url.pathname !== REALTIME_SOCKET_PATH) return false
    void Promise.resolve(this.listener(request, response)).catch(error => {
      this.errors.push(String(error))
      response.destroy()
    })
    return true
  }
}
