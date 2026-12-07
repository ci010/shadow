import { executionTargetContext, executionTargetParameters } from './execution-target.ts'
import { ToolNoEffectError, completedToolFailure, type Tool, type ToolParameters, type ToolResult } from './tool.ts'
import type { LayerFSResources } from '../execution/layerfs/resource-service.ts'
import { parseBranchWorkspace } from '../execution/layerfs/workspace-identity.ts'
import { assertLayerFSSetupOwner } from '../execution/layerfs/bootstrap.ts'

const pathField = {
  type: 'string' as const,
  description: 'Path within the selected LayerFS branch (relative or leading `/`; normalized to leading `/`, no `..` or `\\`).',
}

const messageField = {
  type: 'string' as const,
  description: 'Optional commit message recorded on the LayerFS branch.',
}

const expectedField = {
  type: 'string' as const,
  description: 'Optional expected head commit ID for optimistic concurrency (refuses Conflict if the branch moved).',
}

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
  maxPayloadBytes?: number
  fields: Record<string, FieldSpec>
  required: string[]
  description: string
}

const OP_DEFS: OpDef[] = [
  {
    toolName: 'layerfs_fs_mkdir',
    action: 'mkdir',
    readOnly: false,
    fields: { path: pathField, message: messageField, expected: expectedField },
    required: ['path'],
    description: 'LayerFS 2.x file.mkdir on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_rm',
    action: 'rm',
    readOnly: false,
    fields: {
      path: pathField,
      recursive: { type: 'boolean', description: 'Remove directories recursively when true.' },
      message: messageField,
      expected: expectedField,
    },
    required: ['path'],
    description: 'LayerFS 2.x file.rm on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_cp',
    action: 'cp',
    readOnly: false,
    fields: { from: pathField, to: pathField, message: messageField, expected: expectedField },
    required: ['from', 'to'],
    description: 'LayerFS 2.x file.cp on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_mv',
    action: 'mv',
    readOnly: false,
    fields: { from: pathField, to: pathField, message: messageField, expected: expectedField },
    required: ['from', 'to'],
    description: 'LayerFS 2.x file.mv on a registered current-Project workspace. Commits automatically; main is readonly.',
  },
  {
    toolName: 'layerfs_fs_apply',
    action: 'apply',
    readOnly: false,
    maxPayloadBytes: 512 * 1024,
    fields: { changes: changesField, message: messageField, expected: expectedField },
    required: ['changes'],
    description: 'LayerFS 2.x file.apply (atomic batch of 1–100 write/edit/mkdir/rm/cp/mv/chmod changes, up to 512 KiB). Commits automatically; main is readonly.',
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
    toolName: 'layerfs_branch_merge',
    action: 'merge',
    readOnly: false,
    fields: {
      from: { type: 'string', description: 'Source branch name or commit ID to merge into the selected workspace branch (or into `into`).' },
      into: { type: 'string', description: 'Optional new or existing integration branch name (required when selected workspace is main).' },
      message: messageField,
      expected: expectedField,
    },
    required: ['from'],
    description: 'LayerFS 2.x branch.merge with validated detail: true receipt. Never mutates main directly; use `into` or a non-main branch.',
  },
  {
    toolName: 'layerfs_branch_publish',
    action: 'publish',
    readOnly: false,
    ownerOnly: true,
    fields: {
      at: { type: 'string', description: 'Optional exact immutable commit ID on the selected branch to publish to main.' },
      expected: expectedField,
    },
    required: [],
    description: 'Owner-authorized LayerFS 2.x branch.publish of the selected non-main workspace branch to LayerFS main with validated detail: true receipt. Never modifies host files.',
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

/**
 * Accepts relative or leading-`/` LayerFS branch paths (matching ordinary `read`/`write`),
 * rejecting NUL, backslashes, URLs/virtual prefixes, and `..` traversal.
 * Returns the canonical leading-`/` path required by LayerFS 2.x `file.*`.
 */
export function normalizeFSPath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.includes('\\') ||
    /^(?:v:|https?:)/i.test(value) ||
    value.includes('\0') ||
    value.split('/').includes('..')
  ) {
    throw new ToolNoEffectError('LayerFS branch path without traversal, backslashes, or URL/virtual prefix required.')
  }
  const parts = value.split('/').filter((s) => s && s !== '.')
  return '/' + parts.join('/')
}

function validateRef(value: unknown, label: string) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/.test(value) ||
    value.split('/').includes('..')
  ) {
    throw new ToolNoEffectError(`Invalid ${label}.`)
  }
}

export function validateFSInput(action: string, input: Record<string, unknown>): Record<string, unknown> {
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

  const normalized: Record<string, unknown> = { ...input }

  if (normalized.message !== undefined) {
    if (typeof normalized.message !== 'string' || !normalized.message.trim() || normalized.message.includes('\0') || Buffer.byteLength(normalized.message) > 4096) {
      throw new ToolNoEffectError('message must be a nonempty UTF-8 string (max 4 KiB).')
    }
  }
  if (normalized.expected !== undefined) {
    if (typeof normalized.expected !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(normalized.expected) || normalized.expected.length > 256) {
      throw new ToolNoEffectError('expected must be an immutable hex commit ID.')
    }
  }

  const isRefFrom = action === 'commit_diff' || action === 'merge'
  for (const key of ['path', 'from', 'to']) {
    if (normalized[key] !== undefined && !(isRefFrom && key === 'from')) {
      normalized[key] = normalizeFSPath(normalized[key])
    }
  }
  if (action === 'commit_diff') {
    for (const refKey of ['ref', 'from']) {
      if (normalized[refKey] !== undefined) validateRef(normalized[refKey], refKey)
    }
  }
  if (action === 'merge') {
    validateRef(normalized.from, 'from')
    if (normalized.into !== undefined) {
      validateRef(normalized.into, 'into')
      if (normalized.into === 'main') {
        throw new ToolNoEffectError('Cannot merge directly into main; merge into an integration branch, then publish.')
      }
    }
  }
  if (action === 'publish') {
    if (normalized.at !== undefined) {
      if (typeof normalized.at !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(normalized.at) || normalized.at.length > 256) {
        throw new ToolNoEffectError('at must be an immutable hex commit ID.')
      }
    }
  }
  if (action === 'project_export') {
    if (typeof normalized.destination !== 'string' || !normalized.destination || normalized.destination.includes('\0')) {
      throw new ToolNoEffectError('Valid destination directory path required.')
    }
  }
  if (action === 'apply') {
    if (!Array.isArray(normalized.changes) || !normalized.changes.length || normalized.changes.length > 100) {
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
    const normalizedChanges: Record<string, unknown>[] = []
    for (const item of normalized.changes) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(opFields, item.op)) {
        throw new ToolNoEffectError('Invalid apply change.')
      }
      const spec = opFields[item.op]!
      const allowed = new Set(['op', ...spec.req, ...(spec.opt ?? [])])
      if (Object.keys(item).some((k) => !allowed.has(k))) throw new ToolNoEffectError('Unexpected apply field.')
      const copy: Record<string, unknown> = { ...item }
      for (const key of spec.req) {
        if (['path', 'from', 'to'].includes(key)) copy[key] = normalizeFSPath(copy[key])
        else if (typeof copy[key] !== 'string' || (copy[key] as string).includes('\0')) throw new ToolNoEffectError('Text apply content required.')
      }
      if (copy.replace_all !== undefined && typeof copy.replace_all !== 'boolean') {
        throw new ToolNoEffectError('replace_all must be a boolean.')
      }
      normalizedChanges.push(copy)
    }
    normalized.changes = normalizedChanges
  }

  const maxBytes = def.maxPayloadBytes ?? 65536
  if (Buffer.byteLength(JSON.stringify(normalized)) > maxBytes) {
    throw new ToolNoEffectError(`Filesystem request exceeds ${Math.round(maxBytes / 1024)} KiB.`)
  }
  return normalized
}

export function createLayerFSFSTools(service: LayerFSResources): Tool<ToolResult>[] {
  return OP_DEFS.map((def) => {
    const contract = layerfsFSContracts().find((c) => c.name === def.toolName)!
    return {
      ...contract,
      async execute(input, context) {
        const normalized = validateFSInput(def.action, input)
        if (context.projectId !== service.projectId || context.remoteWorkdir || context.recoveringToolCall) {
          throw new ToolNoEffectError('Current-Project invocation required; no replay/fallback.')
        }
        if (def.ownerOnly) {
          assertLayerFSSetupOwner(context)
        }
        const target = await executionTargetContext(
          normalized,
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
          if (def.action === 'merge' && typeof normalized.into === 'string') {
            // Merging from/with main into a new integration branch is allowed.
          } else {
            throw new ToolNoEffectError('main is readonly; fork a branch.')
          }
        }
        if (def.action === 'publish' && binding.branch === 'main') {
          throw new ToolNoEffectError('Cannot publish main to itself; select a non-main branch workspace.')
        }
        const payload =
          def.action === 'merge'
            ? {
                workspace,
                branch: binding.branch,
                ref: normalized.from,
                ...(normalized.into !== undefined ? { name: normalized.into } : {}),
                ...(normalized.message !== undefined ? { message: normalized.message } : {}),
                ...(normalized.expected !== undefined ? { expected: normalized.expected } : {}),
              }
            : def.action === 'publish'
              ? {
                  workspace,
                  branch: binding.branch,
                  ...(normalized.at !== undefined ? { ref: normalized.at } : {}),
                  ...(normalized.expected !== undefined ? { expected: normalized.expected } : {}),
                }
              : { ...normalized, workspace }
        const output = await service.execute(def.action, payload, target)
        if (typeof output === 'string' && JSON.parse(output).ok === false) {
          return completedToolFailure({ isError: true, content: [{ type: 'text', text: output }] })
        }
        return output
      },
    }
  })
}
