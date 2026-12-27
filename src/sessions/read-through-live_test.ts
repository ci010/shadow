import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { Hono } from 'hono'
import WebSocket from 'ws'
import { createLiveClient } from '../../app/src/live-client.ts'
import { createMobileFetch } from '../../app/src/mobile-client.ts'
import { createProjectLiveState } from '../../app/src/project-live-state.ts'
import { createReplyReads } from '../../app/src/reply-reads.ts'
import { GatewayClientAddressRegistry, serveGateway } from '../gateway/server.ts'
import { normalizeGatewayUpgradeRequest } from '../gateway/websocket.ts'
import { ProjectCatalog } from '../projects/catalog.ts'
import { registerProjectGateway } from '../projects/gateway.ts'
import { RealtimeHub, registerRealtimeRoute } from '../realtime/hub.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SessionReadThrough } from './read-through.ts'
import { createSessionInventoryReader, sessionsApiPlugin } from './routes.ts'
import type { SessionManager } from './session-manager.ts'

// Separate live connections and local receipts. No test-side copying of the
// POST acknowledgement into the other renderer's session summary.
test('desktop and phone advance each other through the project gateway and live summaries', { timeout: 10000 }, async () => withTempWorkspace(async root => {
  const projectId = 'default', sessionId = 'web:chat-shared'
  const times = [1, 2, 3].map(i => new Date(i).toISOString())
  const state = { projectId, sessionId, topic: 'Shared', segmentIndex: 0, finalReplyTimes: times }
  const manager = {
    projectId, inputs: new Map(), listSummaryStates: async () => [state],
    readSessionState: async (id: string) => id === sessionId ? state : null,
    getSessionInferenceDefaults: () => ({ model: 'fixture' }), assertHistoricalFolderAccess: async () => {},
  } as unknown as SessionManager
  const catalog = new ProjectCatalog(join(root, 'home'))
  await catalog.init()
  const hub = new RealtimeHub()
  const readProgress = new SessionReadThrough(':memory:', id => publisher.invalidateSessions(id, undefined, ['metadata']))
  const inventory = createSessionInventoryReader(manager, { readProgress })
  const publisher = hub.registerProject(projectId, undefined, undefined, undefined, topic =>
    topic.kind === 'session-summary' ? inventory(true, topic.scope) : { activity: {} })
  const project = new Hono(), app = new Hono()
  const writes: string[] = []
  sessionsApiPlugin(manager, { inventory, readProgress, authorizeOwnerDecision(request) {
    const device = request.headers.get('authorization')
    if (device !== 'Bearer desktop' && device !== 'Bearer phone') return false
    writes.push(device)
    return true
  } })(project)
  app.use('*', async (c, next) => { normalizeGatewayUpgradeRequest(c); await next() })
  registerRealtimeRoute(app, hub, { authorize: () => true, authorizeTopic: () => true })
  registerProjectGateway(app, { catalog, lookup: () => ({ app: project, run: fn => fn() }),
    start: async () => {}, remove: async () => {}, status: () => ({ state: 'ready' }), clientAddresses: new GatewayClientAddressRegistry() })
  const server = serveGateway(app, { host: '127.0.0.1', port: 0 })
  await server.ready
  const base = `http://127.0.0.1:${server.addr.port}`
  function device(phone: boolean) {
    const client = createLiveClient(base, { socket(url, protocols) { return new WebSocket(url, protocols) as unknown as globalThis.WebSocket } })
    const live = createProjectLiveState({ client: () => client }, { request: async () => assert.fail('unexpected inventory GET') })
    const lease = live.acquireProject(base, projectId, undefined, false, phone ? 'navigation' : 'full')
    const reads = createReplyReads(() => { throw Error('No shared browser storage') })
    const signal = new AbortController().signal
    const disconnect = phone ? reads.connect('https://main.shadow-phone.invalid', createMobileFetch({
      fetch, webviewOrigin: 'https://localhost', signal: () => signal, unauthorized: () => assert.fail('denied'),
      credentials: () => ({ version: 2, expiresAt: null, origin: base, appOrigin: 'https://main.shadow-phone.invalid', accessToken: 'phone' }),
    })) : reads.connect(base, (url, init) => fetch(url, { ...init, headers: { ...init?.headers, authorization: 'Bearer desktop' } }))
    const row = () => lease.sessions.state.value?.[0]
    const unread = () => reads.unread(row())
    return { ready: lease.read, unread, suspend: client.suspend, resume: client.resume,
      mark(at: string) { reads.mark(unread().get(at)!, at) },
      async received(at: string) {
        for (let i = 0; i < 300 && row()?.readThrough !== at; i++) await new Promise(resolve => setTimeout(resolve, 10))
        assert.equal(row()?.readThrough, at)
      },
      close() { disconnect(); lease.release(); live.dispose(); client.dispose() } }
  }
  const desktop = device(false), phone = device(true)
  try {
    await Promise.all([desktop.ready(), phone.ready()])
    assert.equal(phone.unread().size, 3)
    desktop.mark(times[0]!)
    await phone.received(times[0]!)
    assert.deepEqual([...phone.unread().keys()], times.slice(1))
    phone.mark(times[1]!)
    await desktop.received(times[1]!)
    assert.deepEqual([...desktop.unread().keys()], times.slice(2))
    phone.suspend()
    desktop.mark(times[2]!)
    await desktop.received(times[2]!)
    phone.resume()
    await phone.received(times[2]!)
    assert.equal(phone.unread().size, 0)
    assert.deepEqual(writes, ['Bearer desktop', 'Bearer phone', 'Bearer desktop'])
  } finally {
    desktop.close(); phone.close(); hub.close(); readProgress.close(); await server.shutdown(); await server.finished
  }
}))
