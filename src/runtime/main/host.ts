import { projectStoragePath } from '../../utils/data-paths.ts'
import { readStatePool } from '../../sessions/state-read-pool.ts'
import { installChannelSessionsAtStartup } from '../../sessions/channel-session-startup.ts'
import { UserPresence } from '../../sessions/presence.ts'
import type { NodeInventoryResponse } from '../../cluster/node-inventory.ts'
import { createProjectDebugBridge } from '../../projects/debug-bridge.ts'
import { measureStartupProfile, startupProjectOrdinal } from '../startup-profile.ts'
import { appProxyPlugin } from '../../config/proxy-routes.ts'
import { updateBackendNetwork } from '../../execution/network/backend.ts'
import { Hono } from 'hono'
import { configureInbox, InboxStore } from '../../inbox/store.ts'
import { registerInbox } from '../../inbox/routes.ts'
import { startInboxTransport } from '../../inbox/transport.ts'
import { configureExposures, serveExposure } from '../../inbox/expose.ts'
import { IncomingMessage } from 'node:http'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { appDataPaths } from '../../utils/data-paths.ts'
import type { MainRuntimeHandle, MainRuntimeOptions } from './contracts.ts'
import type { Config } from '../../config/schema.ts'
import { CopilotAuthenticatorV2 } from '../../providers/copilot-v2.ts'
import { ProviderSetup } from '../../providers/setup.ts'
import { RuntimeDiagnosticLog } from '../diagnostic-log.ts'
import { createAggregatedProvider } from '../../providers/factory.ts'
import { providerPlugin } from '../../providers/routes.ts'
import { createMainCluster, MAIN_CLUSTER_LAUNCH_CREDENTIAL_EXEMPTIONS } from '../../cluster/main-cluster.ts'
import { AtomicFileRegistrySnapshotAdapter } from '../../cluster/persistence.ts'
import { boundPeer, readMainCutover } from '../../cluster/iroh-cutover.ts'
import { cutoverRegistry } from '../../cluster/cutover-registry.ts'
import { GatewayClientAddressRegistry, isLoopbackGatewayRequest, registerGatewayRoutes, resolveLaunchCredential, serveGateway } from '../../gateway/server.ts'
import { authorizeMainNodeInventory, mainLocalNodeInventory } from '../node-inventory.ts'
import { LocalRuntimeControl } from '../local-control.ts'
import { createProjectScope } from '../../projects/scope.ts'
import { ProjectCatalog } from '../../projects/catalog.ts'
import { AppProviderConfigStore, ProjectConfigStore } from '../../projects/config-store.ts'
import { appAgentVersionDefaultsPlugin } from '../../config/agent-version-routes.ts'
import { appCompactionPlugin } from '../../config/compaction-routes.ts'
import { appModelDefaultsPlugin } from '../../config/model-routes.ts'
import { appWebSearchPlugin } from '../../config/web-search-routes.ts'
import { projectPaths, projectBasePath } from '../../projects/contracts.ts'
import { registerProjectGateway } from '../../projects/gateway.ts'
import type { ProjectRuntime, ProjectRuntimeFactory, ProjectStartupMaintenance } from '../../projects/runtime.ts'
import { StartupMaintenanceQueue } from './startup-maintenance.ts'
import { reserveRemoteSessionWorkdirs, type StartupOwnershipStates } from '../../projects/session-ownership.ts'
import { OtelStore } from '../../otel/store.ts'
import { startHostMetrics } from '../../otel/host-metrics.ts'
import { initializeNodeTelemetry } from '../../otel/runtime.ts'
import { otelPlugin } from '../../otel/routes.ts'
import { RealtimeHub, registerRealtimeRoute, REALTIME_SOCKET_PATH } from '../../realtime/hub.ts'
import type { RealtimeTopic } from '../../realtime/protocol.ts'
import { StartupTimings } from '../startup-timings.ts'
import { createGltfCaptureOwner } from '../../gateway/gltf-capture-auth.ts'
import { DIRECT_DEVICE_UI_ROUTES, directDeviceCapturePath, directDeviceUiPath, DirectDeviceUi } from '../../cluster/direct-device-ui.ts'
import { MainDeviceNetwork } from './device-network.ts'
import { MainIrohNetwork } from './iroh-network.ts'
import { irohUpgradePlugin } from '../../cluster/iroh-upgrade.ts'
import { mobileGatewayConfig } from '../../gateway/mobile-access.ts'
import { MainMobileNetwork } from './mobile-network.ts'
import { a2aRequestProject } from '../../a2a/config.ts'
import { FolderError } from '../../folders/registry.ts'

export async function startProjectHost(
  config: Config,
  options: MainRuntimeOptions,
  factory: ProjectRuntimeFactory,
): Promise<MainRuntimeHandle> {
  const startup = new StartupTimings('host')
  const baseHome = resolve(config.agent.workspace)
  const appPaths = appDataPaths(options.dataDir ?? baseHome)
  const hostHome = appPaths.root
  const catalog = new ProjectCatalog(hostHome, [baseHome])
  await startup.measure('catalog', () => catalog.init())
  for (const project of catalog.list()) {
    if (catalog.isDeleting(project.id)) {
      try { await catalog.remove(project.id) }
      catch (error) { console.error(`[projects:${project.id}] Pending deletion could not finish; retry from the project catalog`, error) }
    }
  }
  const channelMigrationFailures = new Set<string>()
  const startupSessionStates = new Map<string, StartupOwnershipStates>()
  const failures = new Map<string, string>()
  const inspectSessionOwnership = async (id: string, reserveAfter?: Promise<void>): Promise<StartupOwnershipStates | undefined> => {
    const snapshot: StartupOwnershipStates = {}
    catalog.setSessionOwnershipAvailable(id, false)
    try {
      if (channelMigrationFailures.has(id)) throw new Error('Channel migration requires host restart after repair')
      await measureStartupProfile('ownership-project', () =>
        reserveRemoteSessionWorkdirs(projectPaths(hostHome, id).home, catalog, id, snapshot, reserveAfter),
      { projectOrdinal: startupProjectOrdinal(id) })
      catalog.setSessionOwnershipAvailable(id, true)
      return snapshot
    } catch {
      const message = 'Session storage could not be validated. Original data is preserved. Repair the project session data and retry.'
      failures.set(id, message)
      // Never log parser messages: malformed JSON can contain private conversation data.
      console.error(`[projects] session_storage_unavailable: ${message}`)
      return undefined
    }
  }
  await startup.measure('ownership', async () => {
    const projects = catalog.list().filter(project => !catalog.isDeleting(project.id))
    // Exclusive boot-only swaps stay serial and finish before any store opens.
    for (const { id } of projects) {
      catalog.setSessionOwnershipAvailable(id, false)
      try { await installChannelSessionsAtStartup(projectStoragePath(projectPaths(hostHome, id).home, '.sessions'), id) }
      catch { channelMigrationFailures.add(id) }
    }
    // Overlap independent disk reads, not catalog writes. Even a failed scan
    // must wait for its predecessor before releasing the next reservation.
    let tail = Promise.resolve()
    await readStatePool(projects, async ({ id }) => {
      const previous = tail
      const done = Promise.withResolvers<void>()
      tail = done.promise
      try {
        const snapshot = await inspectSessionOwnership(id, previous)
        if (snapshot) startupSessionStates.set(id, snapshot)
      } finally {
        await previous
        done.resolve()
      }
    }, 3)
  })

  const cleanup: Array<() => unknown> = []
  try {
    return await startHostServices()
  } catch (error) {
    for (const close of cleanup.reverse()) {
      try { await close() } catch (cleanupError) { console.error('[projects] Host startup cleanup failed', cleanupError) }
    }
    throw error
  } finally {
    startupSessionStates.clear()
  }

  async function startHostServices(): Promise<MainRuntimeHandle> {
  const app = new Hono()
  const realtimeHub = new RealtimeHub({ projectExists: id => !!catalog.get(id), deferProjectReady: true })
  cleanup.push(() => realtimeHub.close())
  cleanup.push(catalog.observeProjects(() => realtimeHub.invalidateProjects()))
  const hostOtelStore = new OtelStore(appPaths.hostTelemetry, { retention: true })
  let hostTelemetry: ReturnType<typeof initializeNodeTelemetry>
  try { hostTelemetry = initializeNodeTelemetry(hostOtelStore, { serviceName: 'shadow-host' }) }
  catch (error) { hostOtelStore.close(); throw error }
  let telemetryClosed: Promise<void> | undefined
  let stopMetrics: (() => void) | undefined
  const closeTelemetry = () => {
    stopMetrics?.()
    stopMetrics = undefined
    return telemetryClosed ??= hostTelemetry.shutdown().finally(() => hostOtelStore.close())
  }
  cleanup.push(closeTelemetry)
  stopMetrics = startHostMetrics(hostOtelStore)
  const clientAddresses = new GatewayClientAddressRegistry()
  const launchCredential = resolveLaunchCredential(options.gateway?.launchCredential, process.env.GATEWAY_LAUNCH_CREDENTIAL, process.env.WINDOWS_USE_LAUNCH_TOKEN)
  const deletions = new Set<string>()
  const authorizeLiveTopic = (topic: RealtimeTopic) => topic.kind === 'projects' ||
    (!!catalog.get(topic.projectId) && !deletions.has(topic.projectId) && !catalog.isDeleting(topic.projectId))
  const mobileAccess = new MainMobileNetwork({
    live: { hub: realtimeHub, authorizeTopic: authorizeLiveTopic },
    configPath: resolve(appPaths.devices, 'mobile-network.v1.json'),
    launchCredential: launchCredential ?? '', clientAddresses, main: app,
    environment: mobileGatewayConfig(process.env),
  })
  cleanup.push(() => mobileAccess.shutdown())
  let directUi: DirectDeviceUi | undefined
  // Reuse the exact authenticated HTTP request or socket ticket for device presence.
  const liveOwners = new WeakSet<Request>()
  const authorizeOwner = async (request: Request) => {
    if (clientAddresses.resolve(request).startsWith('iroh:') || !launchCredential ||
      !await authorizeMainNodeInventory(request, launchCredential, clientAddresses)) return false
    liveOwners.add(request)
    return true
  }
  const authorizeViewerCapture = createGltfCaptureOwner({ clientAddresses, launchCredential,
    developmentUrl: process.env.VITE_DEV_URL,
    deviceViewer: request => directUi?.captureSignal(request),
    delegated: request => !!directUi?.authorize(request) || mobileAccess.authorizeMain(request),
  })
  const authorize = (request: Request) => !!directUi?.authorize(request) || !!mobileAccess?.authorizeMain(request) || authorizeOwner(request)
  const localNodeId = options.localNodeId ?? 'local'
  // Re-pairing can reuse the same key. Never carry old samples into a new approval.
  const approvalKey = (peer: { credentialId: string; approvedAt: string }) => JSON.stringify([peer.credentialId, peer.approvedAt])
  const presence = new UserPresence(Date.now, undefined, undefined, request => {
    if (liveOwners.has(request)) return { nodeId: localNodeId, bindingId: 'main' }
    const peer = directUi?.admittedNode(request)
    if (peer) return { nodeId: peer.nodeId, bindingId: approvalKey(peer) }
  })
  const deviceUsage = (inventory: NodeInventoryResponse): NodeInventoryResponse => {
    const approved = new Map(mainCluster.registry.getApprovedNodes().map(peer => [peer.nodeId, approvalKey(peer)]))
    return { version: 1, nodes: inventory.nodes.map(node => {
      const bindingId = node.role === 'main' ? 'main' : approved.get(node.nodeId)
      if (!bindingId || node.connection !== 'connected') return node
      return { ...node, occupancy: presence.occupancy({ nodeId: node.nodeId, bindingId }) }
    }) }
  }
  const runtimes = new Map<string, ProjectRuntime>()
  const scopes = new Map<string, ReturnType<typeof createProjectScope>>()
  const debugHost = {
    metadata: () => catalog.list().map(({ id, name }) => ({ id, name })),
    lookup: (id: string) => {
      const runtime = !stopping && !deletions.has(id) && !catalog.isDeleting(id) ? runtimes.get(id) : undefined
      const scope = scopes.get(id)
      return runtime?.debugRead && scope && !scope.closed ? { scope, read: runtime.debugRead } : undefined
    },
  }
  const stores = new Map<string, ProjectConfigStore>()
  const starts = new Map<string, Promise<void>>()
  let stopping = false
  const maintenance = new StartupMaintenanceQueue(scope => !stopping && scopes.get(scope.projectId) === scope
    && runtimes.has(scope.projectId) && !catalog.isDeleting(scope.projectId))
  cleanup.push(() => maintenance.close())
  let activeConfig = config
  const copilotAuth = new CopilotAuthenticatorV2()
  let provider = createAggregatedProvider(config, copilotAuth, hostHome)
  let deviceNetwork: MainDeviceNetwork | undefined
  const registryPath = options.clusterSnapshotPath ?? resolve(appPaths.devices, 'registry.v1.json')
  const directory = dirname(registryPath)
  const cutover = await readMainCutover(directory)
  const irohOnly = cutover !== undefined
  const iroh = new MainIrohNetwork({ app, directory, cutover, phones: mobileAccess,
    addresses: clientAddresses, overrides: options.iroh, owner: authorizeOwner, viewer: request => !!directUi?.authorize(request),
    guard: request => deviceNetwork ? deviceNetwork.guardDedicatedRequest(request, true) : new Response(null, { status: 404 }),
    invalidate: () => directUi?.reset('iroh'),
  })
  mobileAccess.attachIroh(iroh)
  const mainCluster = await startup.measure('cluster', () => createMainCluster({
    acceptsConnection: () => deviceNetwork?.enabled === true || iroh.enabled,
    acceptsDevice: (request, nodeId) => (iroh.isIroh(request) || !!deviceNetwork?.enabled) && iroh.accepts(request, nodeId),
    isIroh: request => iroh.isIroh(request),
    irohPairing: iroh.pairing,
    authorizeInventory: authorize,
    viewerInventory: (inventory, request) => liveOwners.has(request) || directUi?.authorize(request)
      ? deviceUsage(inventory) : inventory,
    localNodeInventory: () => mainLocalNodeInventory({
      localNodeId, implementationVersion: '0.1.0', shellAvailable: options.localExecutor !== false,
      folders: {
        list: () => catalog.folders(),
        lookupWorkdir: ref => {
          for (const runtime of runtimes.values()) {
            const result = runtime.folders.lookupWorkdir(ref)
            if (result?.workdir) return result
          }
          return { node: 'online' }
        },
      },
    }),
    snapshotAdapter: irohOnly ? cutoverRegistry(registryPath, node => cutover ? boundPeer(cutover, node) : undefined)
      : new AtomicFileRegistrySnapshotAdapter(registryPath),
    localHello: { protocolMajor: 1, protocolMinor: 0, implementationVersion: '0.1.0', features: ['workdir-execution-v2'] },
    authorizeOfferCreation: request => !!directUi?.authorize(request) || authorizeOwner(request),
    authorizeNodeAdministration: authorizeOwner,
    clientKey: request => iroh.pairing.peer(request) ?? clientAddresses.resolve(request),
  }))
  cleanup.push(() => mainCluster.closeNodeConnections())
  const network = deviceNetwork = new MainDeviceNetwork({
    sharedGateway: app,
    sharedPort: options.gateway?.port ?? Number(process.env.GATEWAY_PORT ?? process.env.REST_API_PORT ?? 3124),
    authorizeViewer: request => directUi?.authorize(request) ?? false,
    hasViewerCredential: request => directUi?.hasCredential(request) ?? false,
    invalidateUi: () => directUi?.reset('legacy'),
    irohOnly, configPath: resolve(directory, 'device-network.v1.json'),
    cluster: mainCluster,
    clientAddresses,
    authorize: request => (request.method === 'GET' && !!directUi?.authorize(request)) || authorizeOwner(request),
  })
  directUi = new DirectDeviceUi(mainCluster, () => network.enabled || iroh.enabled, Date.now,
    (request, nodeId) => (iroh.isIroh(request) || network.enabled) && iroh.accepts(request, nodeId),
    request => iroh.isIroh(request))
  const upgrade = irohUpgradePlugin({ cluster: () => mainCluster, target: () => iroh.target(),
    viewer: request => !iroh.isIroh(request) && network.enabled ? directUi?.admittedNode(request) : undefined })
  cleanup.push(() => iroh.shutdown())
  cleanup.push(() => directUi?.close())
  cleanup.push(() => network.shutdown())
  await network.init()
  const sharedConfigStore = new AppProviderConfigStore({
    configPath: options.configPath,
    getConfig: () => activeConfig,
    onChanged: async changed => {
      const { builtinPromptVersion: nextVersion, ...nextRest } = changed
      const { builtinPromptVersion: previousVersion, ...previousRest } = activeConfig
      const { compactV2: nextCompactV2, ...nextAgent } = nextRest.agent
      const { compactV2: previousCompactV2, ...previousAgent } = previousRest.agent
      if ((nextVersion !== previousVersion || nextCompactV2 !== previousCompactV2) &&
        isDeepStrictEqual({ ...nextRest, agent: nextAgent }, { ...previousRest, agent: previousAgent })) {
        // Prompt and compaction policies read this shared snapshot when used. Neither needs a provider or MCP reload.
        activeConfig = changed
        return
      }
      const updatedProvider = createAggregatedProvider(changed, copilotAuth, hostHome)
      const previous = activeConfig
      const previousProvider = provider
      activeConfig = changed
      provider = updatedProvider
      try {
        for (const [id, store] of stores) await scopes.get(id)?.run(() => store.refreshShared())
        await updateBackendNetwork(changed.network?.proxyEnabled ?? true)
      } catch (error) {
        activeConfig = previous
        provider = previousProvider
        for (const [id, store] of stores) {
          try { await scopes.get(id)?.run(() => store.refreshShared()) }
          catch (restoreError) { console.error(`[projects:${id}] Provider rollback failed`, restoreError) }
        }
        throw error
      }
      providerSetup.invalidate()
    },
  })
  if (options.configPath) await sharedConfigStore.read()
  const diagnostics = new RuntimeDiagnosticLog()
  const providerSetup = new ProviderSetup({ diagnostics, store: sharedConfigStore, getConfig: () => activeConfig, auth: copilotAuth, accountHome: hostHome })
  cleanup.push(() => providerSetup.dispose())
  const start = (id: string): Promise<void> => {
    if (stopping) return Promise.reject(new Error('Project host is stopping'))
    if (deletions.has(id) || catalog.isDeleting(id)) return Promise.reject(new FolderError('project_deleting', 'Project deletion is pending.', 409))
    if (runtimes.has(id)) return Promise.resolve()
    const pending = starts.get(id)
    if (pending) return pending
    const work = (async () => {
      const project = catalog.get(id)
      if (!project) throw new Error('Project not found')
      const startupStates = startupSessionStates.get(id) ?? await inspectSessionOwnership(id)
      startupSessionStates.delete(id) // Retries must read current state, never reuse failed boot data.
      if (!startupStates || stopping) return
      const scope = createProjectScope(id)
      scopes.set(id, scope)
      const paths = projectPaths(hostHome, id)
      const store = new ProjectConfigStore({
        configPath: paths.configPath, home: paths.home, getSharedConfig: () => activeConfig,
        onChanged: changed => runtimes.get(id)?.updateConfig(changed),
      })
      let runtime: ProjectRuntime | undefined
      let deferred: ProjectStartupMaintenance | undefined
      try {
        const projectStartup = new StartupTimings('project', id)
        const projectConfig = await projectStartup.measure('config', () => store.init())
        runtime = await scope.run(() => factory(projectConfig, {
          presence, deviceUsage,
          debugProjects: createProjectDebugBridge(scope, debugHost),
          startupSessionStates: startupStates,
          deferStartupMaintenance: tasks => { deferred = tasks },
          project, home: paths.home, scope, catalog, configStore: store, diagnostics,
          mainCluster, copilotAuth, accountHome: hostHome, authorize, authorizeViewerCapture, realtimeHub,
          webClientDeviceName: request => directUi?.displayName(request),
          localExecutor: options.localExecutor !== false,
        }))
        await runtime.ready
        if (stopping) {
          await scope.run(() => runtime!.shutdown())
          scope.close()
          return
        }
        stores.set(id, store)
        runtimes.set(id, runtime)
        failures.delete(id)
        // A DELETE may be waiting for this start. Keep the lease pending
        // until that request either commits deletion or restores admission.
        if (!deletions.has(id)) realtimeHub.projectReady(id)
        if (deferred) maintenance.enqueue(scope, deferred)
      } catch (error) {
        if (runtime) await scope.run(() => runtime!.shutdown()).catch(cleanup => console.error(`[projects:${id}] Cleanup failed`, cleanup))
        scope.close()
        scopes.delete(id)
        failures.set(id, 'Project could not start. Check host diagnostics and retry.')
        console.error(`[projects:${id}] Startup failed`, error)
      }
    })()
    starts.set(id, work)
    void work.finally(() => starts.delete(id)).catch(error => console.error('[projects] Startup failed', error))
    return work
  }
  let shutdown: () => Promise<void>
  const localControl = new LocalRuntimeControl('main', () => shutdown())
  app.use('*', async (c, next) => {
    // The node-ws adapter dispatches upgrades through Hono directly, bypassing
    // serveGateway's HTTP request guard. Apply the dedicated-listener policy here too.
    const incoming: unknown = typeof c.env === 'object' && c.env !== null && 'incoming' in c.env ? c.env.incoming : undefined
    if (incoming instanceof IncomingMessage && iroh.isListener(incoming.socket.localPort)) {
      const denied = iroh.guard(c.req.raw, incoming.socket)
      if (denied) return denied
    } else if (incoming instanceof IncomingMessage && network.isDedicatedSocket(incoming.socket.localAddress, incoming.socket.localPort)) {
      const denied = network.guardDedicatedRequest(c.req.raw)
      if (denied) return denied
    }
    await next()
  })
  if (irohOnly) app.post('/pair/v1/offers', c => c.json({ error: 'iroh_only' }, 409))
  const deviceIngress = [...MAIN_CLUSTER_LAUNCH_CREDENTIAL_EXEMPTIONS, ...DIRECT_DEVICE_UI_ROUTES]
  for (const { method, path } of deviceIngress) app.on(method, path, async (c, next) => {
    if (!network.enabled && !iroh.isIroh(c.req.raw) && !iroh.pairing.peer(c.req.raw)) return c.notFound()
    if (c.req.header('Origin')) return c.json({ error: 'browser_access_not_allowed' }, 403)
    await next()
  })
  registerGatewayRoutes(app, [mobileAccess.plugin(), ...mainCluster.plugins, directUi.plugin(), network.plugin(), iroh.plugin(), upgrade, localControl.plugin(), providerSetup.plugin(), appModelDefaultsPlugin(sharedConfigStore), appAgentVersionDefaultsPlugin(sharedConfigStore, () => activeConfig), appCompactionPlugin(sharedConfigStore, () => activeConfig), appWebSearchPlugin(sharedConfigStore, () => activeConfig), appProxyPlugin(sharedConfigStore, () => activeConfig), providerPlugin(() => provider, () => providerSetup.status())], {
    launchCredential, requireCredential: true, clientAddresses,
    delegatedViewer: { authorize: directUi.authorize, ownerSignal: directUi.ownerSignal,
      hasCredential: request => directUi!.hasCredential(request), allowsCrossOrigin: directDeviceUiPath, allowsCaptureBinding: directDeviceCapturePath },
    authorizeClient: request => {
      if (mobileAccess?.authorizeMain(request) || directUi?.authorize(request)) return true
      const projectId = a2aRequestProject(request)
      return projectId && !deletions.has(projectId) && !catalog.isDeleting(projectId)
        ? runtimes.get(projectId)?.authorizeA2a?.(request) ?? false : false
    },
    // The exact GET route checks either the owner credential or a one-use
    // upgrade ticket issued by the non-exempt POST route.
    localLiveSocketPath: REALTIME_SOCKET_PATH,
    launchCredentialExemptions: [...deviceIngress, { method: 'GET', path: REALTIME_SOCKET_PATH }],
  })
  const inbox = new InboxStore(resolve(hostHome, 'inbox.sqlite'))
  configureInbox(inbox)
  configureExposures(() => stopping ? [] : [...runtimes].flatMap(([id, runtime]) =>
    runtime.exposureSource && !deletions.has(id) && !catalog.isDeleting(id) && scopes.get(id)?.closed === false
      ? [runtime.exposureSource] : []))
  const closeInbox = () => { configureExposures(() => []); configureInbox(undefined); inbox.close() }
  cleanup.push(closeInbox)
  registerInbox(app, inbox, authorize)
  // A stale LAN address or malformed optional pairing must not prevent local startup.
  const stopInbox = await startInboxTransport(resolve(appPaths.devices, 'inbox.v1.json'), inbox, serveExposure).catch(() => {
    console.error('[inbox] LAN delivery disabled: check devices/inbox.v1.json and listener availability')
    return () => {}
  })
  cleanup.push(stopInbox)
  registerRealtimeRoute(app, realtimeHub, {
    allowDirect: true,
    authorize: request => !!directUi?.authorize(request) || authorizeOwner(request),
    ownerSignal: request => directUi?.ownerSignal(request),
    authorizeTopic: (request, topic) => authorizeLiveTopic(topic) &&
      (!!directUi?.authorize(request) || liveOwners.has(request)),
  })
  app.get('/api/taskbar-activity', async c => {
    c.header('Cache-Control', 'no-store')
    if (!isLoopbackGatewayRequest(c.req.raw, clientAddresses) || !await authorizeOwner(c.req.raw)) {
      return c.json({ error: 'unauthorized' }, 401)
    }
    // Only ready Projects enter runtimes. No catalog, session IDs or stage data leave Main.
    let failed = false
    for (const { id } of catalog.list()) {
      const runtime = runtimes.get(id), scope = scopes.get(id)
      if (stopping || !runtime || !scope || scope.closed || deletions.has(id) || catalog.isDeleting(id)) continue
      try {
        if (scope.run(() => runtime.taskbarWorking?.())) return c.json({ working: true })
      } catch { failed = true } // Another Project can still establish positive activity.
    }
    return failed ? c.json({ error: 'activity_unavailable' }, 503) : c.json({ working: false })
  })
  const hostDiagnostics = new Hono()
  otelPlugin(hostOtelStore)(hostDiagnostics)
  app.route('/host', hostDiagnostics)
  registerProjectGateway(app, {
    catalog, start, clientAddresses, authorizeUsage: authorize,
    remove: async id => {
      if (deletions.has(id)) throw new FolderError('project_busy', 'Project deletion is already running.', 409)
      deletions.add(id)
      try {
        await starts.get(id)
        await catalog.remove(id, async () => {
          const runtime = runtimes.get(id)
          const scope = scopes.get(id)
          // Revoke HTTP and A2A admission before draining the runtime.
          stores.delete(id)
          if (scope) maintenance.remove(scope)
          if (runtime && scope) await scope.run(() => runtime.shutdown())
          runtimes.delete(id)
          scope?.close()
          scopes.delete(id)
          failures.delete(id)
        })
      } finally {
        deletions.delete(id)
        // A rejected deletion (e.g. Project busy) must not strand existing
        // subscribers. projectReady only promotes a still-pending lease.
        if (!stopping && runtimes.has(id) && !catalog.isDeleting(id)) realtimeHub.projectReady(id)
      }
    },
    lookup: id => {
      const runtime = !stopping && !deletions.has(id) && runtimes.get(id)
      const scope = scopes.get(id)
      return runtime && scope ? { app: runtime.app, run: callback => scope.run(callback) } : undefined
    },
    status: id => stopping ? { state: 'failed', error: 'Project host is stopping.' }
      : catalog.isDeleting(id) ? { state: 'failed', error: 'Deletion is pending. Retry deleting this project.' }
      : runtimes.has(id) ? { state: 'ready' } : failures.has(id)
      ? { state: 'failed', error: failures.get(id) } : { state: 'starting' },
  })
  const businessGateway = serveGateway(app, { ...options.gateway, port: network.sharedPort, clientAddresses })
  cleanup.push(() => businessGateway.shutdown())
  let shutdownPromise: Promise<void> | undefined
  shutdown = () => shutdownPromise ??= (async () => {
    stopping = true
    maintenance.close()
    directUi?.close()
    realtimeHub.close()
    localControl.markStopping()
    const errors: unknown[] = []
    const clean = async (operation: () => unknown) => {
      try { await operation() } catch (error) {
        if (error instanceof AggregateError) errors.push(...error.errors)
        else errors.push(error)
      }
    }
    // Cancel now. A native bind may still be draining, but it must not hold
    // Project teardown open. Join before closing the shared cluster below.
    const irohClosed = clean(() => iroh.shutdown())
    await clean(() => mobileAccess.shutdown())
    await clean(() => Promise.allSettled(starts.values()))
    for (const [id, runtime] of runtimes) {
      const scope = scopes.get(id)!
      await clean(() => scope.run(() => runtime.shutdown()))
      scope.close()
    }
    runtimes.clear()
    stores.clear()
    await clean(() => providerSetup.dispose())
    await clean(() => network.shutdown())
    await irohClosed
    await clean(() => mainCluster.closeNodeConnections())
    await clean(() => businessGateway.shutdown())
    await clean(stopInbox)
    await clean(closeInbox)
    await clean(() => mainCluster.save())
    await clean(closeTelemetry)
    if (errors.length) throw new AggregateError(errors, 'Main shutdown failed')
  })()
  try {
    await startup.measure('gateway', () => businessGateway.ready)
    // Restore only after the gateway can serve, but do not delay local Projects
    // or desktop Ready on optional key storage and UDP binding.
    void iroh.init(mainCluster)
    await mobileAccess.init()
    await startup.measure('projects', async () => {
      // Bound disk/watcher pressure while avoiding one slow Project delaying every other start.
      const projects = catalog.list()[Symbol.iterator]()
      const worker = async () => {
        for (const project of projects) {
          if (!catalog.isDeleting(project.id) && !failures.has(project.id)) await start(project.id)
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, catalog.list().length) }, worker))
    })
    startupSessionStates.clear()
    localControl.markReady()
    startup.ready()
    maintenance.open()
  } catch (error) {
    await shutdown().catch(cleanup => console.error('[projects] Host cleanup failed', cleanup))
    throw error
  }
  return { ready: Promise.resolve(), finished: businessGateway.finished, shutdown }
  }
}
