import { ToolNoEffectError } from '../../tools/tool.ts'

/**
 * LayerFS 2.x immutable branch workspace identity (version 4).
 *
 * Full project reference is `${store}/${project}`.
 * Historical v2/v3 bindings are explicitly rejected with `layerfs_v1_unsupported`
 * so legacy user state is never silently reinterpreted or deleted.
 */
export interface LayerFSBranchWorkspaceV4 {
  version: 4
  store: string
  project: string
  branch: string
  machine: string
  ownerProject: string
  runtimeId: string
  resourceId: string
}

export type LayerFSBranchWorkspace = LayerFSBranchWorkspaceV4

const IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/
const UUID_RE = /^[a-f0-9-]{36}$/
const V4_KEYS = [
  'version',
  'store',
  'project',
  'branch',
  'machine',
  'ownerProject',
  'runtimeId',
  'resourceId',
] as const

export class LayerFSV1UnsupportedError extends ToolNoEffectError {
  readonly code = 'layerfs_v1_unsupported'

  constructor(version: unknown) {
    super(
      `LayerFS workspace binding version ${String(version)} (v1.1.x) is unsupported by LayerFS 2.x. ` +
      'Legacy directories were left untouched; re-register resources under LayerFS 2.x and fork a new workspace.',
    )
    this.name = 'LayerFSV1UnsupportedError'
  }
}

export function branchWorkspaceV4(input: Omit<LayerFSBranchWorkspaceV4, 'version'>): string {
  const payload: LayerFSBranchWorkspaceV4 = {
    version: 4,
    store: input.store,
    project: input.project,
    branch: input.branch,
    machine: input.machine,
    ownerProject: input.ownerProject,
    runtimeId: input.runtimeId,
    resourceId: input.resourceId,
  }
  return 'layerfs:' + Buffer.from(JSON.stringify(payload)).toString('base64url')
}

export function branchWorkspaceProjectRef(binding: Pick<LayerFSBranchWorkspaceV4, 'store' | 'project'>): string {
  return `${binding.store}/${binding.project}`
}

export function parseBranchWorkspace(value: string, expectedProject?: string): LayerFSBranchWorkspaceV4 {
  if (typeof value !== 'string' || !value.startsWith('layerfs:')) {
    throw new ToolNoEffectError('Invalid LayerFS workspace ID.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(value.slice('layerfs:'.length), 'base64url').toString('utf8'))
  } catch {
    throw new ToolNoEffectError('Invalid LayerFS workspace ID.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ToolNoEffectError('Invalid LayerFS workspace ID.')
  }
  const identity = parsed as Record<string, unknown>

  if (identity.version === 2 || identity.version === 3) {
    throw new LayerFSV1UnsupportedError(identity.version)
  }
  if (identity.version !== 4) {
    throw new ToolNoEffectError('Unsupported LayerFS workspace version; retained resources are not removed or inferred.')
  }

  const keys = Object.keys(identity)
  if (keys.length !== V4_KEYS.length || keys.some((key) => !(V4_KEYS as readonly string[]).includes(key))) {
    throw new ToolNoEffectError('Invalid LayerFS v4 branch workspace ID.')
  }

  const store = identity.store
  const project = identity.project
  const branch = identity.branch
  const machine = identity.machine
  const ownerProject = identity.ownerProject
  const runtimeId = identity.runtimeId
  const resourceId = identity.resourceId

  if (
    typeof store !== 'string' || !IDENTIFIER_RE.test(store) ||
    typeof project !== 'string' || !IDENTIFIER_RE.test(project) ||
    typeof branch !== 'string' || !BRANCH_RE.test(branch) || branch.split('/').includes('..') ||
    typeof machine !== 'string' || !IDENTIFIER_RE.test(machine) ||
    typeof ownerProject !== 'string' || !ownerProject ||
    typeof runtimeId !== 'string' || !IDENTIFIER_RE.test(runtimeId) ||
    typeof resourceId !== 'string' || !UUID_RE.test(resourceId)
  ) {
    throw new ToolNoEffectError('Invalid LayerFS v4 immutable resource binding.')
  }

  if (expectedProject !== undefined && project !== expectedProject && `${store}/${project}` !== expectedProject) {
    throw new ToolNoEffectError('Workspace belongs to another Project or quarantined namespace.')
  }

  return {
    version: 4,
    store,
    project,
    branch,
    machine,
    ownerProject,
    runtimeId,
    resourceId,
  }
}
