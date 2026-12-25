import type { Hono } from 'hono'
import type { RuntimeDiagnosticLog } from '../runtime/diagnostic-log.ts'
import type { MainCluster } from '../cluster/main-cluster.ts'
import type { Config } from '../config/schema.ts'
import type { ProjectScope } from './scope.ts'
import type { CopilotAuthenticator } from '../providers/copilot.ts'
import type { FolderRegistry } from '../folders/registry.ts'
import type { ProjectCatalog } from './catalog.ts'
import type { ProjectConfigStore } from './config-store.ts'
import type { ProjectRecord } from './contracts.ts'
import type { RealtimeHub } from '../realtime/hub.ts'

/** Optional work that must never gate local readiness or session admission. */
export interface ProjectStartupMaintenance {
  stats(): Promise<void>
  knowledge(): Promise<void>
}

export interface ProjectRuntimeDependencies {
  /** Main admits these after initial boot. Standalone runtimes run them locally. */
  deferStartupMaintenance?: (tasks: ProjectStartupMaintenance) => void
  presence?: import('../sessions/presence.ts').UserPresence
  deviceUsage?: (inventory: import('../cluster/node-inventory.ts').NodeInventoryResponse) => import('../cluster/node-inventory.ts').NodeInventoryResponse
  /** Single-use ownership scan, only during the initial host boot. */
  startupSessionStates?: import('./session-ownership.ts').StartupOwnershipStates
  debugProjects?: import('../vfs/virtual-fs.ts').VirtualFsHandler
  diagnostics?: RuntimeDiagnosticLog
  /** Omission preserves legacy/test callers. False selects the coordinator tool profile. */
  localExecutor?: boolean
  project: ProjectRecord
  home: string
  scope: ProjectScope
  catalog: ProjectCatalog
  configStore: ProjectConfigStore
  mainCluster: MainCluster
  accountHome?: string
  copilotAuth: CopilotAuthenticator
  authorizeViewerCapture?: import('../gateway/gltf-capture.ts').GltfCaptureOwner
  authorize: (request: Request) => boolean | Promise<boolean>
  /** Host-attested display name of the sending device, if known. */
  webClientDeviceName?: (request: Request) => string | undefined
  realtimeHub?: RealtimeHub
  /** Desktop grants require a local owner, not mobile/device credentials. */
}

export interface ProjectRuntime {
  readonly exposureSource?: import('../inbox/expose.ts').ExposureSource
  /** Host-only reader; never mounted as a general target VFS. */
  debugRead?: import('../vfs/virtual-fs.ts').VirtualFsHandler
  authorizeA2a?(request: Request): boolean
  /** Local owner indicator, scoped to this ready runtime. */
  taskbarWorking?(): boolean
  readonly app: Hono
  readonly folders: FolderRegistry
  readonly ready: Promise<void>
  shutdown(): Promise<void>
  updateConfig(config: Config): void | Promise<void>
}

export type ProjectRuntimeFactory = (config: Config, dependencies: ProjectRuntimeDependencies) => Promise<ProjectRuntime>
