import type { TestContext } from 'node:test'
import type { ViteDevServer } from 'vite'
import { WebSocketServer, type WebSocket } from 'ws'
import type { RealtimeHub } from '../../src/realtime/hub.ts'
import { REALTIME_SOCKET_PATH, REALTIME_SOCKET_PROTOCOL } from '../../src/realtime/socket-ticket.ts'

/** Synthetic credentials only; exercise the real renderer, socket and hub on Vite's origin. */
export function attachRenderedLive(t: TestContext, server: ViteDevServer, hub: RealtimeHub, connected?: (socket: WebSocket) => void) {
  const sockets = new WebSocketServer({ noServer: true, handleProtocols: () => REALTIME_SOCKET_PROTOCOL })
  server.middlewares.use((request, response, next) => {
    if (request.method !== 'POST' || request.url !== REALTIME_SOCKET_PATH) return next()
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ protocol: REALTIME_SOCKET_PROTOCOL, proof: 'ticket.00000000-0000-0000-0000-000000000000' }))
  })
  server.httpServer!.on('upgrade', (request, socket, head) => {
    if (request.url !== REALTIME_SOCKET_PATH) return
    sockets.handleUpgrade(request, socket, head, client => {
      connected?.(client)
      hub.connectSocket(client, () => true)
    })
  })
  t.after(() => {
    hub.close()
    for (const client of sockets.clients) client.terminate()
    sockets.close()
  })
}
