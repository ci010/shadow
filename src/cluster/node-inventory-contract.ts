import type { ExecutionSupport, WorkdirAdvertisement } from '../execution/workdir-advertisement.ts'
import type { DeviceOccupancy } from '../sessions/presence-contract.ts'

export interface NodeInventoryResponse { readonly version: 1; readonly nodes: readonly NodeInventoryEntry[] }
export interface NodeInventoryEntry {
  /** Supplied only by the host for authorized device views, not by a node advertisement. */
  readonly occupancy?: DeviceOccupancy
  readonly nodeId: string
  readonly displayName: string
  readonly role: 'main' | 'child'
  readonly connection: 'connected' | 'offline' | 'revoked'
  readonly executionProtocol: 'compatible' | 'upgrade-required' | 'unknown'
  readonly workdirs: readonly WorkdirAdvertisement[]
  readonly support: ExecutionSupport
  readonly implementationVersion?: string
  readonly lastSeen?: string
  readonly supportsManagedSessions?: boolean
}
