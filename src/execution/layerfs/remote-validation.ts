import { z } from 'zod'
import { resourceSchema } from './resources.ts'
import { installationSchema } from './managed.ts'
import { validateFSInput } from '../../tools/layerfs-fs.ts'
import { validateLayerArgs } from '../../tools/layerfs.ts'
import { parseBranchWorkspace } from './workspace-identity.ts'
import type { RemoteLayerFSCall } from './remote-contract.ts'
import { ToolNoEffectError } from '../../tools/tool.ts'

const text = z.string().min(1).max(2000).regex(/^[^\x00-\x1f\x7f]+$/)
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const branch = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/).refine((v) => !v.split('/').includes('..'))
const reference = z.object({ sessionId: text, physicalId: text, requestId: text }).strict()
const workspace = z.string().min(1).max(2048)
const cursor = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f/]+$/)
const create = {
  source: text,
  branch: branch.optional(),
  idempotencyKey: text.optional(),
  description: z.string().max(2000).optional(),
  name: name.optional(),
}

const schemas: Partial<Record<RemoteLayerFSCall['action'], z.ZodTypeAny>> = {
  contexts_revoke: z.object({}).strict(),
  doctor: z.object({}).strict(),
  bootstrap_status: z.object({}).strict(),
  resource_list: z.object({}).strict(),
  setup_plan: z.object({ installation: installationSchema }).strict(),
  setup: z.object({ plan: text, approval: reference, approved: z.literal(true), allowRootWorker: z.literal(true) }).strict(),
  bootstrap_plan: z.object({ distribution: name.optional() }).strict(),
  bootstrap: z.object({ plan: text, approval: reference, approved: z.literal(true), allowRootWorker: z.literal(true), allowDownloads: z.literal(true) }).strict(),
  bootstrap_cancel: z.object({ targetJobId: z.string().regex(/^layerfs-target:[a-f0-9-]{36}$/) }).strict(),
  bootstrap_reconcile: z.object({ targetJobId: z.string().regex(/^layerfs-target:[a-f0-9-]{36}$/) }).strict(),
  runtime_plan: z.object({ runtimeId: name }).strict(),
  runtime_start: z.object({ runtimeId: name }).strict(),
  runtime_recover: z.object({ runtimeId: name }).strict(),
  runtime_status: z.object({ runtimeId: name }).strict(),
  runtime_context: z.object({ runtimeId: name, sourceName: name.optional() }).strict(),
  project_init: z.object({
    runtimeId: name,
    name,
    sourceFolder: text,
    store: name.optional(),
    layerfsProject: name.optional(),
    machine: name.optional(),
    sandboxMode: z.enum(['sandbox', 'host']).optional(),
    image: text.optional(),
    source: z.object({ repository: z.string().url(), commit: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
  }).strict(),
  resource_register: resourceSchema,
  resource_inspect: z.object({ resourceId: z.string().uuid() }).strict(),
  workspace_create: z.object({ ...create, source: z.string().uuid() }).strict(),
  workspace_fork: z.object({ ...create, source: branch, sourceBinding: workspace }).strict(),
  reconcile: z.object({ requestId: z.string().uuid() }).strict(),
  read: z.object({
    workspace,
    path: text,
    offset: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    cursor: cursor.optional(),
  }).strict(),
  write: z.object({
    workspace,
    path: text,
    content: z.string(),
    match: z.string().min(1).optional(),
    flag: z.literal('g').optional(),
  }).strict(),
  search: z.object({
    workspace,
    path: text,
    handler: z.enum(['grep', 'glob']),
    query: text,
    include: text.optional(),
    exclude: text.optional(),
    context: z.number().int().nonnegative().max(20).optional(),
    cursor: cursor.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  exec: z.object({
    workspace,
    command: z.string().min(1).max(65536).refine((v) => !v.includes('\0')),
    cwd: text.optional(),
    outputLimitBytes: z.number().int().min(1024).max(8388608).optional(),
  }).strict(),
  ensure_ready: z.object({ workspace }).strict(),
  status: z.object({ workspace }).strict(),
  branches: z.object({ workspace, cursor: cursor.optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  history: z.object({ workspace, cursor: cursor.optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  diff_commits: z.object({
    workspace,
    ref: z.string().regex(/^(?:[a-f0-9]{2})+$/),
    from: z.string().regex(/^(?:[a-f0-9]{2})+$/).optional(),
    branch: z.string().regex(/^(?:[a-f0-9]{2})+$/).optional(),
    cursor: cursor.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
}

const FS_ACTIONS = new Set(['mkdir', 'rm', 'cp', 'mv', 'apply', 'blame', 'file_history', 'commit_diff', 'merge', 'publish', 'project_export'])
const BRANCH_ACTIONS = new Set([
  'ensure_ready',
  'read',
  'write',
  'search',
  'exec',
  'status',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'apply',
  'blame',
  'file_history',
  'commit_diff',
  'merge',
  'publish',
  'project_export',
  'branches',
  'history',
  'diff_commits',
])

/** Pure request validation runs before target journal admission or any service construction. */
export function validateRemoteLayerFSInput(call: RemoteLayerFSCall): void {
  const schema = schemas[call.action]
  if (schema) {
    schema.parse(call.input)
    if (['read', 'write', 'search', 'exec', 'status'].includes(call.action)) {
      validateLayerArgs({ ...call.input, action: call.action }, call.authority.projectScope)
    }
  } else if (FS_ACTIONS.has(call.action)) {
    validateFSInput(call.action, call.input)
  } else {
    throw new ToolNoEffectError('Unsupported typed LayerFS 2.x input')
  }

  if (BRANCH_ACTIONS.has(call.action) && typeof call.input.workspace !== 'string') {
    throw new ToolNoEffectError('Registered LayerFS workspace required')
  }

  const bound = call.input.workspace ?? call.input.sourceBinding
  if (bound !== undefined) {
    if (typeof bound !== 'string') throw new ToolNoEffectError('Exact registered LayerFS workspace required')
    const binding = parseBranchWorkspace(bound)
    if (binding.version !== 4 || binding.ownerProject !== call.authority.projectScope) {
      throw new ToolNoEffectError('LayerFS workspace belongs to another Project or uses unsupported legacy binding')
    }
    if (binding.branch === 'main' && ['write', 'exec', 'mkdir', 'rm', 'cp', 'mv', 'apply'].includes(call.action)) {
      throw new ToolNoEffectError('main is readonly; fork a branch')
    }
    if (call.action === 'workspace_fork' && binding.branch !== call.input.source) {
      throw new ToolNoEffectError('LayerFS source branch mismatch')
    }
  }
}
