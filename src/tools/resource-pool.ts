import type { ResourcePoolManager } from '../execution/resource-pools.ts'
import type { ExecutionContext } from './context.ts'
import type { Tool, ToolParameters } from './tool.ts'

export const RESOURCE_CLAIM_TOOL_NAME = 'resource_claim'
export const RESOURCE_RELEASE_TOOL_NAME = 'resource_release'

export const isResourcePoolTool = (name: string): boolean =>
  name === RESOURCE_CLAIM_TOOL_NAME || name === RESOURCE_RELEASE_TOOL_NAME

export class ResourceClaimTool implements Tool {
  readonly name = RESOURCE_CLAIM_TOOL_NAME
  readonly description = 'Atomically claim a free slot from a Project-declared Resource Pool (defined in v:config/resources.json). Probes live process ledger and configured ports on Main and Child devices, automatically selecting a free device and avoiding active Shadow sessions, crashed Shadow orphans, and external user processes. Leases auto-release when the session sleeps, completes, or stops.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      pool: {
        type: 'string',
        description: 'Pool name declared in v:config/resources.json (e.g. "augloop"). Provide pool or slot_id.',
      },
      slot_id: {
        type: 'string',
        description: 'Optional exact slot ID if targeting one specific slot instead of letting the runtime pick any free slot in the pool.',
      },
      device: {
        type: 'string',
        description: 'Optional preferred device nodeId or displayName to filter slots within the pool.',
      },
      note: {
        type: 'string',
        description: 'Optional short reason shown to other sessions inspecting v:resources (max 200 chars).',
      },
    },
  }
  readonly supportsRemoteWorkdir = true
  readonly supportsLayerFSWorkdir = true

  constructor(private readonly manager: ResourcePoolManager) {}

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    const pool = typeof args.pool === 'string' && args.pool.trim() ? args.pool.trim() : undefined
    const slotId = typeof args.slot_id === 'string' && args.slot_id.trim() ? args.slot_id.trim() : undefined
    const device = typeof args.device === 'string' && args.device.trim() ? args.device.trim() : undefined
    const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined
    if (!pool && !slotId) {
      return JSON.stringify({
        ok: false,
        reason: 'invalid-arguments',
        message: 'Provide either pool or slot_id. Read v:resources to see declared pools and slots.',
      }, null, 2)
    }
    const result = await this.manager.claim({
      sessionId: context.sessionId,
      pool,
      slotId,
      device,
      note,
      signal: context.signal,
    })
    return JSON.stringify(result, null, 2)
  }
}

export class ResourceReleaseTool implements Tool {
  readonly name = RESOURCE_RELEASE_TOOL_NAME
  readonly description = 'Release a Project Resource Pool lease held by the current session. Only the owning session may release its lease.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      lease_id: {
        type: 'string',
        description: 'Lease ID returned by resource_claim or listed in v:resources/leases/mine.',
      },
      slot_id: {
        type: 'string',
        description: 'Alternative to lease_id: exact slot ID currently held by this session.',
      },
    },
  }
  readonly supportsRemoteWorkdir = true
  readonly supportsLayerFSWorkdir = true

  constructor(private readonly manager: ResourcePoolManager) {}

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    const leaseId = typeof args.lease_id === 'string' && args.lease_id.trim() ? args.lease_id.trim() : undefined
    const slotId = typeof args.slot_id === 'string' && args.slot_id.trim() ? args.slot_id.trim() : undefined
    if (!leaseId && !slotId) {
      return JSON.stringify({
        result: 'not-held-by-caller',
        message: 'Provide lease_id or slot_id to release.',
      }, null, 2)
    }
    return JSON.stringify(this.manager.release({
      sessionId: context.sessionId,
      leaseId,
      slotId,
    }), null, 2)
  }
}
