import type { WorkdirRefV2 } from '../sessions/workdir-ref.ts'
import type { RemoteLayerFSLocation } from '../execution/layerfs/remote-location.ts'
import type { WorkdirIdentityV1 } from '../execution/workdir-identity.ts'

export class FolderError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 404 | 409 | 500 | 503 = 400,
  ) {
    super(message)
    this.name = 'FolderError'
  }
}

/** Optional, versioned extension: old records remain roots with unknown ownership. */
export interface WorkspaceLineage {
  version: 1
  parentId: string
  backend: 'git-worktree' | 'layerfs'
  ownership: 'shadow-derived'
}

interface FolderBase {
  lineage?: WorkspaceLineage
  projectId?: string
  id: string
  name: string
  path: string
  description?: string
  createdAt: string
}

export interface LocalFolderRecord extends FolderBase {
  kind?: 'local'
}

export interface RemoteFolderRecord extends FolderBase {
  kind: 'remote'
  /** Display metadata only. Never resolve this path on Main. */
  path: string
  workdir: WorkdirRefV2
  identity: WorkdirIdentityV1
}

/** Non-host resource. path is sandbox display metadata, never a Main path. */
export interface LayerFSFolderRecord extends FolderBase {
  kind: 'layerfs'
  /** Target-owned LayerFS service binding; absent means the local Project service. */
  location?: RemoteLayerFSLocation
  mount: string
  workdir: WorkdirRefV2
}

export type FolderRecord = LocalFolderRecord | RemoteFolderRecord | LayerFSFolderRecord

export interface CloneOperation {
  id: string
  state: 'running' | 'succeeded' | 'failed' | 'cancelled'
  destination: string
  folder?: FolderRecord
  error?: string
}
