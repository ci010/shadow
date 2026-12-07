import { executionTargetContext, executionTargetParameters } from './execution-target.ts'
import { ToolNoEffectError, completedToolFailure, type Tool, type ToolParameters, type ToolResult } from './tool.ts'
import type { LayerFSResources } from '../execution/layerfs/resource-service.ts'
import { parseBranchWorkspace } from '../execution/layerfs/workspace-identity.ts'
import { assertLayerFSSetupOwner } from '../execution/layerfs/bootstrap.ts'

const pathField = { type: 'string' as const, description: 'Absolute path within the selected LayerFS branch (leading `/`).' }

const changesField = {
  type: 'array' as const,
  description: 'Ordered LayerFS 2.x file.apply changes: write {op:"write",path,content}, edit {op:"edit",path,old_string,new_string,replace_all?}, mkdir/rm {op,path}, cp/mv {op,from,to}, chmod {op:"chmod",path,mode}. One atomic commit.',
  items: {
    type: 'object' as const,
    additionalProperties: false,
    required: ['op'],
    properties: {
      op: { type: 'string' as const },
      path: { type: 'string' as const },
      content: { type: 'string' as const },
      old_string: { type: 'string' as const },
      new_string: { type: 'string' as const },
      replace_all: { type: 'boolean' as const },
      from: { type: 'string' as const },
      to: { type: 'string' as const },
      mode: { type: 'string' as const },
    },
  },
}

type FieldSpec = Record<string, unknown>

interface OpDef {
  toolName: string
  action: string
  readOnly: boolean
  ownerOnly?: boolean
  fields: Record<string, FieldSpec>
  required: string[]
  description: string
}

const OP_DEFS: OpDef[] = [
  {
    toolName: 'layerfs_fs_mkdir',
    action: 'mkdir',
    readOnly: false,
    fields: { path: pathField },
    required: ['path'],
    description: 'LayerFS 2.x file.mkdir on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_rm',
    action: 'rm',
    readOnly: false,
    fields: { path: pathField, recursive: { type: 'boolean', description: 'Remove directories recursively when true.' } },
    required: ['path'],
    description: 'LayerFS 2.x file.rm on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_cp',
    action: 'cp',
    readOnly: false,
    fields: { from: pathField, to: pathField },
    required: ['from', 'to'],
    description: 'LayerFS 2.x file.cp on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_mv',
    action: 'mv',
    readOnly: false,
    fields: { from: pathField, to: pathField },
    required: ['from', 'to'],
    description: 'LayerFS 2.x file.mv on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_apply',
    action: 'apply',
    readOnly: false,
    fields: { changes: changesField },
    required: ['changes'],
    description: 'LayerFS 2.x file.apply (atomic batch of write/edit/mkdir/rm/cp/mv/chmod). Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_blame',
    action: 'blame',
    readOnly: true,
    fields: { path: pathField, line: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 } },
    required: ['path'],
    description: 'LayerFS 2.x file.blame on a registered current-Project workspace. Read-only committed state.',
  },
  {
    toolName: 'layerfs_fs_history',
    action: 'file_history',
    readOnly: true,
    fields: {
      path: pathField,
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      cursor: { type: 'string', description: 'Optional keyset cursor from previous page.' },
    },
    required: ['path'],
    description: 'LayerFS 2.x file.history listing commits that modified a path. Read-only committed state.',
  },
  {
    toolName: 'layerfs_commit_diff',
    action: 'commit_diff',
    readOnly: true,
    fields: {
      ref: { type: 'string', description: 'Target commit ID or branch name.' },
      from: { type: 'string', description: 'Optional base commit ID or branch name.' },
      path: pathField,
      withPatch: { type: 'boolean', description: 'Include unified diff patch hunks when true.' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      cursor: { type: 'string' },
    },
    required: ['ref'],
    description: 'LayerFS 2.x commit.diff comparing commits/branches with optional path filter and patch hunks. Read-only.',
  },
  {
    toolName: 'layerfs_project_export',
    action: 'project_export',
    readOnly: false,
    ownerOnly: true,
    fields: {
      destination: { type: 'string', description: 'Target export directory path on the LayerFS runtime host.' },
      at: { type: 'string', description: 'Optional immutable commit ID to export instead of branch head.' },
    },
    required: ['destination'],
    description: 'Owner-authorized LayerFS 2.x project.export of a branch/commit tree to a host directory.',
  },
]

const OP_BY_ACTION = new Map(OP_DEFS.map((def) => [def.action, def]))

export function layerfsFSContracts() {
  return OP_DEFS.map((def) => ({
    name: def.toolName,
    supportsLayerFSWorkdir: true,
    description: def.description,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { workspace: executionTargetParameters.workspace, ...def.fields },
      required: [...def.required],
    } as ToolParameters,
  }))
}

function validatePath(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\\') || value.includes('\0') || value.split('/').includes('..')) {
    throw new ToolNoEffectError('Absolute LayerFS path (leading `/`) without traversal required.')
  }
}

export function validateFSInput(action: string, input: Record<string, unknown>) {
  const def = OP_BY_ACTION.get(action)
  if (!def) throw new ToolNoEffectError(`Unsupported LayerFS 2.x filesystem operation: ${action}`)

  for (const key of Object.keys(input)) {
    if (key !== 'workspace' && !Object.hasOwn(def.fields, key)) {
      throw new ToolNoEffectError(`Unexpected ${key}.`)
    }
  }
  for (const key of def.required) {
    if (input[key] === undefined) throw new ToolNoEffectError(`Missing ${key}.`)
  }

  for (const key of ['path', 'from', 'to']) {
    if (input[key] !== undefined && !(action === 'commit_diff' && key === 'from')) {
      validatePath(input[key])
    }
  }
  if (action === 'commit_diff') {
    for (const refKey of ['ref', 'from']) {
      if (
        input[refKey] !== undefined &&
        (typeof input[refKey] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/.test(String(input[refKey])) || String(input[refKey]).split('/').includes('..'))
      ) {
        throw new ToolNoEffectError(`Invalid ${refKey}.`)
      }
    }
  }
  if (action === 'project_export') {
    if (typeof input.destination !== 'string' || !input.destination || input.destination.includes('\0')) {
      throw new ToolNoEffectError('Valid destination directory path required.')
    }
  }
  if (action === 'apply') {
    if (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > 100) {
      throw new ToolNoEffectError('apply requires 1–100 ordered changes.')
    }
    const opFields: Record<string, { req: string[]; opt?: string[] }> = {
      write: { req: ['path', 'content'] },
      edit: { req: ['path', 'old_string', 'new_string'], opt: ['replace_all'] },
      mkdir: { req: ['path'] },
      rm: { req: ['path'] },
      cp: { req: ['from', 'to'] },
      mv: { req: ['from', 'to'] },
      chmod: { req: ['path', 'mode'] },
    }
    for (const item of input.changes) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(opFields, item.op)) {
        throw new ToolNoEffectError('Invalid apply change.')
      }
      const spec = opFields[item.op]!
      const allowed = new Set(['op', ...spec.req, ...(spec.opt ?? [])])
      if (Object.keys(item).some((k) => !allowed.has(k))) throw new ToolNoEffectError('Unexpected apply field.')
      for (const key of spec.req) {
        if (['path', 'from', 'to'].includes(key)) validatePath(item[key])
        else if (typeof item[key] !== 'string' || item[key].includes('\0')) throw new ToolNoEffectError('Text apply content required.')
      }
      if (item.replace_all !== undefined && typeof item.replace_all !== 'boolean') {
        throw new ToolNoEffectError('replace_all must be a boolean.')
      }
    }
  }

  if (Buffer.byteLength(JSON.stringify(input)) > 65536) {
    throw new ToolNoEffectError('Filesystem request exceeds 64 KiB.')
  }
}

export function createLayerFSFSTools(service: LayerFSResources): Tool<ToolResult>[] {
  return OP_DEFS.map((def) => {
    const contract = layerfsFSContracts().find((c) => c.name === def.toolName)!
    return {
      ...contract,
      async execute(input, context) {
        validateFSInput(def.action, input)
        if (context.projectId !== service.projectId || context.remoteWorkdir || context.recoveringToolCall) {
          throw new ToolNoEffectError('Current-Project invocation required; no replay/fallback.')
        }
        if (def.ownerOnly) {
          assertLayerFSSetupOwner(context)
        }
        const target = await executionTargetContext(
          input,
          context,
          def.readOnly ? 'filesystem.read' : 'filesystem.write',
        )
        const workspace = target.layerfsWorkdir?.workspace
        if (!workspace || target.remoteWorkdir) {
          throw new ToolNoEffectError('Registered LayerFS workspace required; no host fallback.')
        }
        const binding = parseBranchWorkspace(workspace)
        if (binding.version !== 4 || binding.ownerProject !== service.projectId || !service.catalog.hasWorkspace(workspace)) {
          throw new ToolNoEffectError('Unregistered current-Project LayerFS 2.x (v4) binding.')
        }
        if (binding.branch === 'main' && !def.readOnly && !def.ownerOnly) {
          throw new ToolNoEffectError('main is readonly; fork a branch.')
        }
        const output = await service.execute(def.action, { ...input, workspace }, target)
        if (typeof output === 'string' && JSON.parse(output).ok === false) {
          return completedToolFailure({ isError: true, content: [{ type: 'text', text: output }] })
        }
        return output
      },
    }
  })
}
