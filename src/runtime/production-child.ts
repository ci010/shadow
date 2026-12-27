import { BrowserMigrationService, BROWSER_STATE_OPERATION } from '../browser/migration-service.ts'
import { SharedChrome } from '../browser/shared-chrome.ts'
import { bundledChromeAdapter } from '../browser/chrome-adapter.ts'
import { attachmentTarget } from '../browser/session-browsers.ts'
import { McpConnection } from '../mcp/client.ts'
import { createManagedDesktopConnection } from '../desktop-mcp/service.ts'
import { homedir } from 'node:os'
import { ChildMcpService } from '../mcp/child-service.ts'
import { readChildMcpConfig, resolveChildMcpSource, resolveChildManagedMcpGrant } from '../mcp/child-config.ts'
import { assertExecutionSupported } from '../execution/workdir-contracts.ts'
import { RemoteLayerFSService } from '../execution/layerfs/remote-service.ts'
import { RemoteLayerFSRuntimes } from '../execution/layerfs/remote-runtime.ts'
import { LAYERFS_REMOTE_OPERATION, LAYERFS_REMOTE_FEATURE } from '../execution/layerfs/remote-contract.ts'
import { ProcessManager } from '../execution/processes/manager.ts'
import {
  createNodeProcessProbeHandler,
  NODE_PROCESS_PROBE_OPERATION,
  ProcessLedger,
} from '../execution/process-ledger.ts'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { ManagedChildWorkdirs } from '../execution/managed-child-workdirs.ts'
import { requestDeviceChallengeProtocol, requestDeviceUiGrant } from '../cluster/device-challenge-client.ts'
import { AtomicDeviceCredentialReferenceStore } from '../cluster/device-credential-reference-store.ts'
import {
  ProtectedEd25519DeviceCredentialProvider,
  resolveDeviceCredentialForConnect,
  validateDeviceCredentialReferenceV1,
} from '../cluster/device-credentials.ts'
import { createPlatformDeviceKeyStore } from '../cluster/protected-device-key-stores.ts'
import type { ExecutionSupport } from '../cluster/contracts.ts'
import type { NodeWebSocketFactory } from '../cluster/websocket-node-transport.ts'
import { LocalExecutor } from '../execution/local-executor.ts'
import { JournaledShellExecutor, ShellJournal } from '../execution/shell-journal.ts'
import { hasMatchingChildBinding, openChildBridge } from '../network/iroh/child.ts'
import { matchesLegacyUpgrade, pairingScopeEndpoint } from '../cluster/iroh-upgrade.ts'
import { isIrohMainEndpoint, type ChildBootstrapConfigV1 } from './bootstrap-config.ts'
import { effectiveChildConfig } from './child-cutover.ts'
import { ChildMainConnector } from './child-main-connector.ts'
import {
  type ChildRuntimeHandle,
  type ChildRuntimeService,
  startChildRuntime,
} from './child-runtime.ts'
import type { RuntimeDerivedPaths } from './runtime-cli.ts'
import type { ProtectedDeviceKeyStore } from '../cluster/device-credentials.ts'
import type { DeviceCredentialReferenceStore } from '../cluster/device-credential-reference-store.ts'
import type { ChallengeFetch } from '../cluster/device-challenge-client.ts'
import { ChildDesktopControl } from './child-desktop-ipc.ts'
import { childLocalNodeInventory } from './node-inventory.ts'

export interface ProductionChildOptions {
  readonly keyStore?: ProtectedDeviceKeyStore
  readonly referenceStore?: DeviceCredentialReferenceStore
  readonly processManager?: ProcessManager
  readonly webSocketFactory?: NodeWebSocketFactory
  readonly fetchChallenge?: ChallengeFetch
  readonly desktopChannel?: ConstructorParameters<typeof ChildDesktopControl>[0]
}

export async function startProductionChildRuntime(
  config: ChildBootstrapConfigV1,
  paths: RuntimeDerivedPaths,
  options: ProductionChildOptions = {},
): Promise<ChildRuntimeHandle> {
  assertChildTransport(config)
  const referenceStore = options.referenceStore ??
    new AtomicDeviceCredentialReferenceStore(paths.childCredentialPath)
  const referenceValue = await referenceStore.load()
  if (referenceValue === null) {
    throw new Error(
      `Child credential reference is missing at "${paths.childCredentialPath}"`,
    )
  }
  const validation = validateDeviceCredentialReferenceV1(referenceValue)
  if (!validation.success) throw new TypeError(validation.errors.join('; '))
  const reference = validation.value
  const bootstrapEndpoint = config.mainEndpoint
  config = await effectiveChildConfig(config, paths.dataDir, reference)
  const keyStore = options.keyStore ??
    createPlatformDeviceKeyStore(paths.dataDir)
  const credentialProvider = new ProtectedEd25519DeviceCredentialProvider(
    keyStore,
  )
  const processLedger = new ProcessLedger(join(paths.dataDir, 'process-ledger.v1.json'), config.localNodeId)
  await processLedger.init()
  const processManager = options.processManager ?? new ProcessManager({
    onSpawn: (managed, ownership) => {
      processLedger.recordStart({
        pid: managed.pid,
        projectId: ownership?.projectId,
        sessionId: ownership?.sessionId,
        execId: ownership?.execId,
        command: managed.command,
        cwd: managed.cwd,
        startedAt: managed.startedAt,
      })
    },
    onExit: (managed, status) => {
      processLedger.recordExit(managed.pid, status.code)
    },
  })
  // Re-pairing must not advertise a previous Main's managed workdirs.
  const scopeEndpoint = await pairingScopeEndpoint(paths.dataDir, config.localNodeId, reference.credentialId, bootstrapEndpoint)
  const pairingScope = createHash('sha256').update(JSON.stringify([
    new URL(scopeEndpoint).href, reference.credentialId,
  ])).digest('hex')
  const mcpConfig = await readChildMcpConfig(join(paths.dataDir, 'child-mcp.json'))
  const registeredWorkdirs = config.workdirs ?? []
  const grantedMcpWorkdirs = new Set(registeredWorkdirs.filter(binding => mcpConfig.some(grant =>
    grant.pairingId === reference.credentialId && grant.workdirId === binding.workdirId && (grant.sources.servers.length > 0 || grant.browser || grant.desktop),
  )).map(binding => binding.workdirId))
  const workdirs = new ManagedChildWorkdirs(
    join(paths.dataDir, 'managed-session-workdirs-v1', pairingScope), config.localNodeId, registeredWorkdirs,
    homedir(), config.allowDeviceHome === true, grantedMcpWorkdirs,
  )
  await workdirs.init()
  const browsers = new Map<string, SharedChrome>()
  const migrations = new Map<string, BrowserMigrationService>()
  const browserRoot = (projectScope: string) => {
    if (!/^[a-f0-9]{32}$/.test(projectScope)) throw new Error('Invalid browser Project scope')
    return join(paths.dataDir, 'managed-mcp-v1', pairingScope, projectScope)
  }
  const projectBrowser = (root: string) => {
    let browser = browsers.get(root)
    if (!browser) { browser = new SharedChrome(join(root, 'profiles')); browsers.set(root, browser) }
    return browser
  }
  const migration = {
    handles: (operation: string) => operation === BROWSER_STATE_OPERATION,
    failureOutcome: 'unknown' as const,
    execute: async (request: import('../execution/contracts.ts').ExecutionRequestV2, signal: AbortSignal) => {
      await workdirs.assertCanExecute(request, signal)
      const root = browserRoot(request.projectScope!)
      let service = migrations.get(root)
      if (!service) { service = new BrowserMigrationService(join(root, 'migration'), projectBrowser(root)); migrations.set(root, service) }
      return JSON.stringify(await service.call({ nodeId: request.nodeId, projectScope: request.projectScope!, workdirId: request.workdirId!, sessionId: request.sessionId }, request.args, signal))
    },
  }
  const mcp = new ChildMcpService(async (request, source, _action, signal) => {
    await workdirs.assertCanExecute(request, signal)
    if (source === 'chrome-devtools') {
      const root = browserRoot(request.projectScope!)
      const browser = browsers.get(root)
      const choice = browser?.selectedChoice()
      if (browser?.importedSource() && choice) {
        return { config: { name: source, transport: 'stdio' as const }, managed: async () => {
          const adapter = bundledChromeAdapter()
          const endpoint = attachmentTarget(await browser.ensure(choice, signal))
          const config = { name: source, transport: 'stdio' as const, command: adapter.command, env: adapter.env, args: [...adapter.args, '--page-id-routing', ...endpoint.arguments] }
          return { config, connection: new McpConnection(config, adapter.cwd), receipt: browser.copyReport() }
        } }
      }
    }
    if (source === 'agent-desktop') {
      if (!/^[a-f0-9]{32}$/.test(request.projectScope ?? '')) throw new Error('Invalid desktop Project scope')
      return {
        config: { name: source, transport: 'stdio' as const },
        managed: () => createManagedDesktopConnection(paths.dataDir, `${pairingScope}\0${request.projectScope!}`),
      }
    }
    if (source === 'chrome-devtools') {
      const { grant, cwd } = resolveChildManagedMcpGrant(mcpConfig, reference.credentialId, request, source, registeredWorkdirs)
      const root = browserRoot(request.projectScope!)
      const config = { name: source, transport: 'stdio' as const }
      if (grant.browser) {
        const choice = grant.browser
        return { config, managed: async () => {
          const adapter = bundledChromeAdapter()
          let browser = browsers.get(root)
          if (!browser) { browser = new SharedChrome(join(root, 'profiles')); browsers.set(root, browser) }
          const endpoint = attachmentTarget(await browser.ensure(choice, signal))
          const launch = { ...config, command: adapter.command, env: adapter.env,
            args: [...adapter.args, '--page-id-routing', ...endpoint.arguments] }
          return { config: launch, connection: new McpConnection(launch, adapter.cwd, cwd), receipt: browser.copyReport() }
        } }
      }
      throw new Error('Child managed source not granted')
    }
    return resolveChildMcpSource(mcpConfig, reference.credentialId, request, source, registeredWorkdirs)
  })
  const layerfsRuntimes = new RemoteLayerFSRuntimes(join(paths.dataDir, 'layerfs-project-services-v1', pairingScope), config.localNodeId, () => ({ online: connection === 'connected', epoch: connectionEpoch, pairingId: reference.credentialId }))
  const layerfsService = new RemoteLayerFSService({ nodeId: config.localNodeId, pairingId: reference.credentialId,
    directory: join(paths.dataDir, 'layerfs-service-receipts-v1', pairingScope),
    // Only the authenticated paired Main can dispatch jobs on this connector. Main
    // injects Project and owner assertions; model tools cannot address this handler.
    authorize: async (request, call, signal) => {
      signal.throwIfAborted()
      if (process.platform !== 'win32' || request.projectScope !== call.authority.projectScope) throw new Error('Target LayerFS service unavailable or Project mismatch')
    }, preflight: call => layerfsRuntimes.preflight(call), dispatch: (call, context, observe) => layerfsRuntimes.dispatch(call, context, observe),
  })
  const processProbeHandler = createNodeProcessProbeHandler(
    processLedger,
    () => new Set(processManager.list().filter(proc => proc.exitedAt === undefined).map(proc => proc.pid)),
  )
  const support = (): ExecutionSupport => ({ operations: ['process.execute', NODE_PROCESS_PROBE_OPERATION, ...workdirs.support.operations, ...(process.platform === 'win32' ? [LAYERFS_REMOTE_OPERATION] : [])] })
  const journal = new ShellJournal(join(paths.dataDir, 'shell-executions-v1', pairingScope))
  const executor = new JournaledShellExecutor(new LocalExecutor(
    processManager,
    config.localNodeId,
    [...workdirs.operationHandlers, layerfsService, processProbeHandler, mcp, migration],
    async (request, signal) => {
      if (request.operation === LAYERFS_REMOTE_OPERATION) {
        assertExecutionSupported(request, workdirs.workdirs, support())
        await layerfsService.admit(request, signal)
      } else if (request.workdirId === undefined && (request.operation === 'process.execute' || request.operation === NODE_PROCESS_PROBE_OPERATION)) assertExecutionSupported(request, workdirs.workdirs, support())
      else await workdirs.assertCanExecute(request, signal)
    },
    request => journal.processResultPath(request),
  ), journal)
  let bridge: Awaited<ReturnType<typeof openChildBridge>> | undefined
  const apiBase = () => bridge?.apiBase ?? config.mainEndpoint
  const validateCredential = async (signal: AbortSignal): Promise<void> => {
    await resolveDeviceCredentialForConnect(
      credentialProvider,
      reference,
      {
        endpoint: config.mainEndpoint,
        localNodeId: config.localNodeId,
        signal,
      },
    )
    const child = { ...config, dataDir: paths.dataDir, keyStore }
    if (isIrohMainEndpoint(config.mainEndpoint)) bridge = await openChildBridge(child, signal, { supervised: true })
    else if (!await matchesLegacyUpgrade(paths.dataDir, config.localNodeId, reference.credentialId, config.mainEndpoint)) {
      await hasMatchingChildBinding(child)
    }
  }
  const connector = new ChildMainConnector({
    localHello: {
      protocolMajor: 1,
      protocolMinor: 0,
      implementationVersion: '0.1.0',
      features: ['workdir-execution-v2', ...(process.platform === 'win32' ? [LAYERFS_REMOTE_FEATURE] : [])],
    },
    authentication: {
      deviceId: reference.deviceId,
      nodeId: reference.nodeId,
      credentialId: reference.credentialId,
    },
    executor,
    support,
    workdirs: () => workdirs.workdirs,
    webSocketFactory: options.webSocketFactory,
    authenticationProtocol: async ({ endpoint, authentication, signal }) => {
      // Discovery has its own deadline. Start the challenge budget only once
      // the pinned transport is available, not while Main is restarting.
      await bridge?.connect()
      const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)])
      const credential = await resolveDeviceCredentialForConnect(
        credentialProvider,
        reference,
        { endpoint: config.mainEndpoint, localNodeId: config.localNodeId, signal: boundedSignal },
      )
      return await requestDeviceChallengeProtocol(
        endpoint,
        authentication,
        credential.proof,
        options.fetchChallenge,
        boundedSignal,
      )
    },
    irohHeartbeat: isIrohMainEndpoint(config.mainEndpoint),
    session: { maxOutboundQueue: 128, heartbeatTimeoutMs: 90_000 },
  })
  workdirs.onWorkdir = async workdir => {
    await connector.advertiseWorkdir(workdir)
  }

  let runtime: ChildRuntimeHandle | undefined
  let connection: 'connecting' | 'connected' | 'offline' = 'connecting'
  let connectionError: string | null = null
  let connectionEpoch = 0
  let grant: { token: string; expiresAt: number } | undefined
  let grantRequest: Promise<string | null> | undefined
  let grantEpoch = new AbortController()
  let lastInvalidation = 0
  const requestGrant = (signal: AbortSignal) => {
    if (bridge && connection !== 'connected') return Promise.resolve(null)
    if (grant && grant.expiresAt > Date.now() + 60_000) return Promise.resolve(grant.token)
    const epoch = grantEpoch.signal
    return grantRequest ??= (async () => {
      const bounded = AbortSignal.any([signal, epoch, AbortSignal.timeout(8000)])
      const credential = await resolveDeviceCredentialForConnect(credentialProvider, reference,
        { endpoint: config.mainEndpoint, localNodeId: config.localNodeId, signal: bounded })
      const value = await requestDeviceUiGrant(apiBase(), credential, bounded, options.fetchChallenge)
      if (!value || bounded.aborted) return null
      grant = value
      return grant.token
    })().finally(() => { if (!epoch.aborted) grantRequest = undefined })
  }
  const desktop = options.desktopChannel ? new ChildDesktopControl(options.desktopChannel, {
      get endpoint() { return apiBase() },
      invalidateGrant: () => {
        const now = Date.now()
        if (now - lastInvalidation < 1000) return
        lastInvalidation = now
        grant = undefined
      },
      grant: requestGrant,
      stop: () => runtime?.shutdown(),
      inventory: async () => ({ version: 1, nodes: [await childLocalNodeInventory(config, workdirs.workdirs, support(), '0.1.0', connection === 'connected' ? 'connected' : 'offline')] }),
      status: () => ({
        version: 1, nodeId: config.localNodeId, mainEndpoint: apiBase(),
        connection, error: connectionError, fingerprint: reference.deviceIdentityFingerprint,
        dataDir: paths.dataDir, workdirs: config.workdirs ?? [],
        allowInsecureLocalTransport: config.allowInsecureLocalTransport ?? false,
      }),
    })
    : undefined
  runtime = startChildRuntime(config, {
    nodeIdentity: {
      start: validateCredential,
      async shutdown() { await bridge?.close() },
    },
    localExecutors: new LocalExecutorService(processManager, workdirs, async () => { await Promise.all([layerfsRuntimes.close(), mcp.reset(), ...[...migrations.values()].map(service => service.reset()), ...[...browsers.values()].map(browser => browser.shutdown())]) }),
    mainConnector: connector,
    localControl: desktop,
  }, { apiBase, connectionChanged: (state, error) => {
    if ((connection === 'connected') !== (state === 'connected')) {
      connectionEpoch++
      grant = undefined
      grantRequest = undefined
      grantEpoch.abort()
      grantEpoch = new AbortController()
    }
    connection = state
    connectionError = error && bridge
      ? 'Iroh Main unavailable. Check device approval or revocation, LAN connectivity and private relay; retrying automatically.'
      : error
    if (state === 'connected') bridge?.online(requestGrant)
    else bridge?.offline()
    if (state !== 'connected') void mcp.reset().catch(() => console.error('[child] MCP disconnect cleanup failed'))
  } })
  if (desktop) runtime.ready.then(() => desktop.markReady(), () => {})
  return runtime
}

class LocalExecutorService implements ChildRuntimeService {
  constructor(readonly processManager: ProcessManager, readonly workdirs: ManagedChildWorkdirs, readonly closeLayerFS?: () => Promise<void>) {}

  start(_signal: AbortSignal): Promise<void> {
    return Promise.resolve()
  }

  async shutdown(): Promise<void> {
    const running = this.processManager.list().filter((process) =>
      process.exitedAt === undefined
    )
    await Promise.all(running.map((process) => this.processManager.terminate(process)))
    await this.workdirs.settleAllocations()
    await this.closeLayerFS?.()
  }
}

function assertChildTransport(config: ChildBootstrapConfigV1): void {
  const endpoint = new URL(config.mainEndpoint)
  if (endpoint.protocol === 'iroh:' && (!isIrohMainEndpoint(config.mainEndpoint) || config.allowInsecureLocalTransport)) {
    throw new TypeError('Invalid Iroh Child transport')
  }
  if (
    endpoint.protocol === 'http:' &&
    !config.allowInsecureLocalTransport &&
    !['localhost', '127.0.0.1', '::1'].includes(endpoint.hostname)
  ) {
    throw new TypeError(
      'Non-loopback Child transport requires https or explicit local opt-in',
    )
  }
}
