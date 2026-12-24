export interface MainRuntimeHandle {
  readonly ready: Promise<void>
  readonly finished: Promise<void>
  shutdown(): Promise<void>
}

export interface MainRuntimeOptions {
  /** Canonical app data root; direct callers default to agent.workspace. */
  readonly dataDir?: string
  /** Agent host execution; omitted preserves legacy standalone behavior. */
  readonly localExecutor?: boolean
  readonly localNodeId?: string
  readonly configPath?: string
  readonly clusterSnapshotPath?: string
  /** Embedded/test hosts may supply an isolated key store and a specific private interface. */
  readonly iroh?: {
    readonly keyStore?: import('../../cluster/device-credentials.ts').ProtectedDeviceKeyStore
    readonly host?: string
  }
  readonly gateway?: {
    readonly port?: number
    readonly host?: string
    readonly launchCredential?: string
  }
}
