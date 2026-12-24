import { assertExecutionProtocol } from '../execution/workdir-contracts.ts'
import type { Hono } from 'hono'
import type { GatewayPlugin } from '../gateway/types.ts'
import { upgradeGatewayWebSocket } from '../gateway/websocket.ts'
import type { JobEventV1, JobRequestV2 } from '../execution/contracts.ts'
import type { RemoteNodeJobDispatcher } from '../execution/remote-executor.ts'
import type { VersionHelloV1 } from './contracts.ts'
import {
  NodeConnectionSession,
  type NodeConnectionSessionOptions,
} from './node-connection-session.ts'
import type { DuplexCloseInfo, NodeMessageDuplex } from './node-transport.ts'
import type { InMemoryPairingNodeRegistry } from './registry.ts'
import type { DeviceAuthenticationV1 } from './registry.ts'
import {
  acceptAuthenticatedNodeWebSocket,
  type NodeWebSocketTransportOptions,
} from './websocket-node-transport.ts'

export interface NodeWebSocketUpgrade {
  (
    request: Request,
    protocol?: string,
  ): { readonly socket: WebSocket; readonly response: Response }
}

export interface VerifiedNodeUpgrade {
  readonly authentication: DeviceAuthenticationV1
  readonly protocol?: string
}

export interface MainNodeSession {
  run(): Promise<void>
  close(info: DuplexCloseInfo): Promise<void>
  readonly state?: string
  sendHeartbeat?(): void
  checkLiveness?(): Promise<boolean>
  hasAdvertisedNodeSupport?(): boolean
  hasAdvertisedWorkdir?(workdirId: string): boolean
  supportsExecutionProtocol?(): boolean
  dispatchJob?(request: JobRequestV2): JobRequestV2
  dispatchCancellation?(jobId: string): void
}

export interface NodeWebSocketApiOptions {
  readonly acceptsConnection?: (() => boolean) | undefined
  readonly isIroh?: ((request: Request) => boolean) | undefined
  readonly registry: InMemoryPairingNodeRegistry
  readonly localHello: VersionHelloV1
  readonly authorizeUpgrade: (
    request: Request,
  ) => VerifiedNodeUpgrade | null | Promise<VerifiedNodeUpgrade | null>
  readonly session: NodeConnectionSessionOptions
  readonly transport?: NodeWebSocketTransportOptions
  readonly upgrade?: NodeWebSocketUpgrade
  readonly createSession?: (
    transport: NodeMessageDuplex,
    authentication: DeviceAuthenticationV1,
  ) => MainNodeSession
}

export interface NodeWebSocketApi extends RemoteNodeJobDispatcher {
  readonly plugin: GatewayPlugin
  readonly activeSessionCount: number
  isNodeConnected(nodeId: string): boolean
  hasAdvertisedNodeSupport(nodeId: string): boolean
  hasAdvertisedWorkdir(nodeId: string, workdirId: string): boolean
  supportsExecutionProtocol(nodeId: string): boolean
  closeNode(nodeId: string, reason: string): Promise<void>
  disconnectAll(reason: string, transport?: 'legacy' | 'iroh'): Promise<void>
  closeAll(reason?: string): Promise<void>
}

const shutdownCloseInfo = (reason: string): DuplexCloseInfo => ({
  code: 'peer-going-away',
  reason,
  clean: true,
})

export function createNodeWebSocketApi(
  options: NodeWebSocketApiOptions,
): NodeWebSocketApi {
  const sessions = new Map<MainNodeSession, string>()
  const encryptedSessions = new WeakSet<MainNodeSession>()
  const sessionsByNode = new Map<string, MainNodeSession>()
  const jobs = new Map<string, {
    readonly nodeId: string
    readonly session: MainNodeSession
    readonly onEvent: (event: JobEventV1) => void
    readonly onDisconnect: (reason: string) => void
  }>()
  let closing = false
  let closePromise: Promise<void> | undefined
  const createSession = options.createSession ??
    ((transport, authentication) => {
      let session: NodeConnectionSession
      const configuredOnJobEvent = options.session.onJobEvent
      session = new NodeConnectionSession(
        options.registry,
        transport,
        options.localHello,
        {
          ...options.session,
          expectedAuthentication: authentication,
          onJobEvent: async (event, request) => {
            const job = jobs.get(event.jobId)
            try {
              if (job?.session === session) job.onEvent(event)
              await configuredOnJobEvent?.(event, request)
            } finally {
              if ('receipt' in event && job?.session === session) jobs.delete(event.jobId)
            }
          },
        },
      )
      return session
    })

  const plugin = (app: Hono): void => {
    app.get('/cluster/v1/node', async (context) => {
      if (closing || options.acceptsConnection?.() === false) return context.json({ error: 'cluster_stopping' }, 503)
      if (context.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
        return context.json({ error: 'websocket_upgrade_required' }, 426, {
          'Upgrade': 'websocket',
        })
      }
      const verified = await options.authorizeUpgrade(context.req.raw)
      if (verified === null) {
        return context.json({ error: 'unauthorized' }, 401)
      }

      const attach = (socket: WebSocket) => {
        if (closing || options.acceptsConnection?.() === false || options.registry.getNodeState(verified.authentication.nodeId) === 'revoked') {
          socket.close(1001, 'Main node listener is shutting down')
          return
        }
        const transport = acceptAuthenticatedNodeWebSocket(
          socket,
          options.transport,
        )
        const session = createSession(transport, verified.authentication)
        const nodeId = verified.authentication.nodeId
        sessions.set(session, nodeId)
        const previous = sessionsByNode.get(nodeId)
        sessionsByNode.set(nodeId, session)
        if (previous && previous !== session) {
          void previous.close({
            code: 'replaced',
            reason: 'A newer connection replaced this node session',
            clean: true,
          })
        }
        // An idle execution stream is independent of the workbench's live WS.
        // Do not impose new heartbeat requirements on older HTTP peers.
        const encrypted = options.isIroh?.(context.req.raw) === true
        if (encrypted) encryptedSessions.add(session)
        const timer = encrypted ? setInterval(() => {
          if (session.state !== 'authenticated' || !session.checkLiveness) return
          void session.checkLiveness().then(alive => {
            if (alive && session.state === 'authenticated') session.sendHeartbeat?.()
          }).catch(() => session.close(shutdownCloseInfo('Device heartbeat failed'))).catch(() => {})
        }, 15_000).unref() : undefined
        void session.run().catch(() => {}).finally(() => {
          clearInterval(timer)
          sessions.delete(session)
          if (sessionsByNode.get(nodeId) === session) {
            sessionsByNode.delete(nodeId)
          }
          disconnectSessionJobs(
            session,
            'Remote node connection closed before the job completed',
          )
        })
      }
      try {
        if (options.upgrade) {
          const upgraded = options.upgrade(context.req.raw, verified.protocol)
          attach(upgraded.socket)
          return upgraded.response
        }
        return await upgradeGatewayWebSocket(
          app,
          context,
          (socket) => attach(socket as unknown as WebSocket),
          verified.protocol,
        )
      } catch (error) {
        console.warn('[cluster] WebSocket upgrade failed:', error instanceof Error ? error.message : 'unknown upgrade error')
        return context.json({ error: 'websocket_upgrade_failed' }, 400)
      }
    })
  }

  const api: NodeWebSocketApi = {
    plugin,
    get activeSessionCount(): number {
      return sessions.size
    },
    isNodeConnected(nodeId): boolean {
      return sessionsByNode.get(nodeId)?.state === 'authenticated'
    },
    hasAdvertisedNodeSupport(nodeId): boolean {
      return sessionsByNode.get(nodeId)?.hasAdvertisedNodeSupport?.() === true
    },
    hasAdvertisedWorkdir(nodeId, workdirId): boolean {
      return sessionsByNode.get(nodeId)?.hasAdvertisedWorkdir?.(workdirId) === true
    },
    supportsExecutionProtocol(nodeId): boolean {
      return sessionsByNode.get(nodeId)?.supportsExecutionProtocol?.() === true
    },
    async closeNode(nodeId, reason): Promise<void> {
      sessionsByNode.delete(nodeId)
      await Promise.all([...sessions].filter(([, id]) => id === nodeId).map(async ([session]) => {
        disconnectSessionJobs(session, reason)
        await session.close({ code: 'revoked', reason, clean: true })
      }))
    },
    async disconnectAll(reason, transport): Promise<void> {
      // A migrated node may have either kind of session. Use the verified socket, not its registry profile.
      await Promise.all([...sessions].map(([session, nodeId]) => {
        if (transport && (transport === 'iroh') !== encryptedSessions.has(session)) return
        if (sessionsByNode.get(nodeId) === session) sessionsByNode.delete(nodeId)
        disconnectSessionJobs(session, reason)
        return session.close(shutdownCloseInfo(reason))
      }))
    },
    closeAll(reason = 'Main node listener is shutting down'): Promise<void> {
      if (closePromise) return closePromise
      closing = true
      closePromise = Promise.all(
        [...sessions.keys()].map((session) =>
          session.close(shutdownCloseInfo(reason))
        ),
      ).then(() => undefined)
      return closePromise
    },
    dispatchJob(request, callbacks): void {
      if (closing) throw new Error('Main node listener is shutting down')
      if (jobs.has(request.jobId)) {
        throw new Error('Remote job is already tracked')
      }
      const session = sessionsByNode.get(request.nodeId)
      if (
        !session || session.state !== 'authenticated' ||
        !session.dispatchJob
      ) {
        throw new Error('Remote node is not connected and authenticated')
      }
      if (!session.supportsExecutionProtocol?.()) assertExecutionProtocol([])
      jobs.set(request.jobId, {
        nodeId: request.nodeId,
        session,
        ...callbacks,
      })
      try {
        session.dispatchJob(request)
      } catch (error) {
        jobs.delete(request.jobId)
        throw error
      }
    },
    dispatchCancellation(nodeId, jobId): void {
      const job = jobs.get(jobId)
      if (job?.nodeId !== nodeId || !job.session.dispatchCancellation) {
        throw new Error('Remote job is not active on the requested node')
      }
      job.session.dispatchCancellation(jobId)
    },
  }
  return api

  function disconnectSessionJobs(
    session: MainNodeSession,
    reason: string,
  ): void {
    for (const [jobId, job] of jobs) {
      if (job.session !== session) continue
      jobs.delete(jobId)
      job.onDisconnect(reason)
    }
  }
}
