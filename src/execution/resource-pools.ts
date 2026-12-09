import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { NodeInventoryResponse } from '../cluster/node-inventory.ts'
import type { Executor } from './executor.ts'
import {
  NODE_PROCESS_PROBE_OPERATION,
  type InspectedShadowProcess,
  type NodeProcessProbeResult,
  type PortOccupancyProbe,
} from './process-ledger.ts'

export const RESOURCE_POOL_CONFIG_VERSION = 1

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/

export const ResourceSlotConfigSchema = z.object({
  id: z.string().regex(identifierPattern, 'Slot id must be 1–128 safe identifier characters'),
  pool: z.string().regex(identifierPattern, 'Pool name must be 1–128 safe identifier characters'),
  /** Exact nodeId or displayName from v:devices (or "local" for Main). */
  device: z.string().min(1).max(256),
  /** Optional TCP ports to probe for real occupancy on that device. */
  ports: z.array(z.number().int().min(1).max(65535)).max(32).optional(),
  description: z.string().max(400).optional(),
}).strict()

export const ResourcePoolsConfigSchema = z.object({
  version: z.literal(RESOURCE_POOL_CONFIG_VERSION),
  slots: z.array(ResourceSlotConfigSchema).max(128),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>()
  for (let index = 0; index < value.slots.length; index++) {
    const id = value.slots[index].id
    if (seen.has(id)) {
      ctx.addIssue({ code: 'custom', message: `Duplicate resource slot id: ${id}`, path: ['slots', index, 'id'] })
    }
    seen.add(id)
  }
})

export type ResourceSlotConfig = z.infer<typeof ResourceSlotConfigSchema>
export type ResourcePoolsConfig = z.infer<typeof ResourcePoolsConfigSchema>

export type ResourceSlotStatus =
  | 'free'
  | 'held'
  | 'active-shadow-busy'
  | 'orphaned-shadow-busy'
  | 'external-busy'
  | 'device-offline'
  | 'probe-unavailable'

export interface ResourceLeaseRecord {
  leaseId: string
  slotId: string
  pool: string
  device: string
  resolvedNodeId: string
  sessionId: string
  claimedAt: string
  note?: string
}

export interface ResourceSlotInspection {
  id: string
  pool: string
  device: string
  resolvedNodeId?: string
  deviceDisplayName?: string
  deviceRole?: 'main' | 'child'
  deviceOnline: boolean
  ports: number[]
  description?: string
  status: ResourceSlotStatus
  lease?: {
    leaseId?: string
    sessionId: string
    claimedAt: string
    note?: string
    ownedByCaller: boolean
  }
  probe?: {
    probedAt: string
    osProbeSupported: boolean
    activeProcesses: InspectedShadowProcess[]
    orphanedProcesses: InspectedShadowProcess[]
    ports: PortOccupancyProbe[]
    error?: string
  }
}

export type ResourceClaimResult =
  | {
    ok: true
    alreadyHeld?: boolean
    leaseId: string
    slotId: string
    pool: string
    device: string
    resolvedNodeId: string
    deviceDisplayName?: string
    deviceRole?: 'main' | 'child'
    ports: number[]
    note?: string
  }
  | {
    ok: false
    reason: 'pool-not-found' | 'slot-not-found' | 'no-free-slot'
    pool?: string
    slotId?: string
    candidates: ResourceSlotInspection[]
    message: string
  }

export interface NodeProbeDispatcher {
  probeNode(nodeId: string, options: {
    ports?: readonly number[]
    projectId?: string
    sessionId: string
    signal: AbortSignal
  }): Promise<NodeProcessProbeResult>
}

export function createNodeProbeDispatcher(options: {
  localNodeId: () => string
  probeLocal: (ports: readonly number[], projectId: string | undefined, signal: AbortSignal) => Promise<NodeProcessProbeResult>
  remoteExecutor?: Executor
  projectId: string
}): NodeProbeDispatcher {
  return {
    async probeNode(nodeId, req) {
      const localId = options.localNodeId()
      if (nodeId === 'local' || nodeId === localId) {
        return options.probeLocal(req.ports ?? [], req.projectId ?? options.projectId, req.signal)
      }
      if (!options.remoteExecutor) {
        throw new Error(`Remote node probe unavailable for device ${nodeId}.`)
      }
      const now = Date.now()
      const jobId = `probe-${randomUUID()}`
      const request = {
        version: 2 as const,
        jobId,
        idempotencyKey: jobId,
        turnId: jobId,
        nodeId,
        operation: NODE_PROCESS_PROBE_OPERATION,
        args: {
          ports: [...(req.ports ?? [])],
          ...(req.projectId ?? options.projectId ? { projectId: req.projectId ?? options.projectId } : {}),
        },
        createdAt: new Date(now).toISOString(),
        deadlineAt: new Date(now + 10_000).toISOString(),
        sessionId: req.sessionId,
      }
      let stdout = ''
      let failedMessage: string | undefined
      for await (const event of options.remoteExecutor.execute(request, req.signal)) {
        if (event.type === 'stdout') stdout += event.chunk
        else if (event.type === 'failed' || event.type === 'rejected' || event.type === 'expired' || event.type === 'cancel-acknowledged') {
          failedMessage = event.receipt.reason?.message ?? `Remote node probe ${event.type}`
        }
      }
      if (failedMessage) throw new Error(failedMessage)
      const parsed = JSON.parse(stdout) as NodeProcessProbeResult
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.activeProcesses) || !Array.isArray(parsed.orphanedProcesses)) {
        throw new Error(`Malformed node.process.probe response from ${nodeId}`)
      }
      return parsed
    },
  }
}

export class ResourcePoolConfigStore {
  constructor(private readonly filePath: string) {}

  async read(): Promise<ResourcePoolsConfig> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      return ResourcePoolsConfigSchema.parse(parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { version: RESOURCE_POOL_CONFIG_VERSION, slots: [] }
      }
      throw error
    }
  }

  revision(config: ResourcePoolsConfig): string {
    return createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16)
  }

  async write(config: ResourcePoolsConfig): Promise<string> {
    const validated = ResourcePoolsConfigSchema.parse(config)
    await mkdir(dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(validated, null, 2) + '\n', 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, this.filePath)
    return this.revision(validated)
  }
}

export class ResourcePoolManager {
  private readonly leasesBySlot = new Map<string, ResourceLeaseRecord>()
  private readonly leasesById = new Map<string, ResourceLeaseRecord>()
  private claimChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: {
      projectId: string
      configStore: ResourcePoolConfigStore
      inventory: () => NodeInventoryResponse | undefined
      probeDispatcher: NodeProbeDispatcher
    },
  ) {}

  async readConfig(): Promise<ResourcePoolsConfig> {
    return this.options.configStore.read()
  }

  listLeases(sessionId?: string): ResourceLeaseRecord[] {
    const all = [...this.leasesBySlot.values()]
    return sessionId ? all.filter(lease => lease.sessionId === sessionId) : all
  }

  private resolveNode(deviceRef: string) {
    const inventory = this.options.inventory()
    if (!inventory) return undefined
    if (deviceRef === 'local') {
      return inventory.nodes.find(node => node.role === 'main')
    }
    return inventory.nodes.find(node => node.nodeId === deviceRef)
      ?? inventory.nodes.find(node => node.displayName.toLowerCase() === deviceRef.toLowerCase())
  }

  async inspectSlots(options: {
    callerSessionId: string
    pool?: string
    slotId?: string
    probe?: boolean
    signal: AbortSignal
  }): Promise<ResourceSlotInspection[]> {
    const config = await this.options.configStore.read()
    let slots = config.slots
    if (options.pool) slots = slots.filter(slot => slot.pool === options.pool)
    if (options.slotId) slots = slots.filter(slot => slot.id === options.slotId)
    return Promise.all(slots.map(slot => this.inspectOne(slot, options.callerSessionId, options.probe !== false, options.signal)))
  }

  private async inspectOne(
    slot: ResourceSlotConfig,
    callerSessionId: string,
    shouldProbe: boolean,
    signal: AbortSignal,
  ): Promise<ResourceSlotInspection> {
    const node = this.resolveNode(slot.device)
    const online = !!node && node.connection === 'connected' && (node.role === 'main' || node.executionProtocol === 'compatible')
    const lease = this.leasesBySlot.get(slot.id)
    const ports = slot.ports ?? []

    const base: Omit<ResourceSlotInspection, 'status'> = {
      id: slot.id,
      pool: slot.pool,
      device: slot.device,
      ...(node ? { resolvedNodeId: node.nodeId, deviceDisplayName: node.displayName, deviceRole: node.role } : {}),
      deviceOnline: online,
      ports,
      ...(slot.description ? { description: slot.description } : {}),
      ...(lease ? {
        lease: {
          ...(lease.sessionId === callerSessionId ? { leaseId: lease.leaseId } : {}),
          sessionId: lease.sessionId,
          claimedAt: lease.claimedAt,
          ...(lease.note ? { note: lease.note } : {}),
          ownedByCaller: lease.sessionId === callerSessionId,
        },
      } : {}),
    }

    if (lease) {
      return { ...base, status: 'held' }
    }
    if (!online || !node) {
      return { ...base, status: 'device-offline' }
    }
    if (!shouldProbe) {
      return { ...base, status: 'free' }
    }

    const supportsProbe = node.role === 'main' || node.support.operations.includes(NODE_PROCESS_PROBE_OPERATION)
    if (!supportsProbe) {
      return {
        ...base,
        status: ports.length > 0 ? 'probe-unavailable' : 'free',
        probe: {
          probedAt: new Date().toISOString(),
          osProbeSupported: false,
          activeProcesses: [],
          orphanedProcesses: [],
          ports: ports.map(port => ({ port, state: 'unknown', error: 'Child node does not support node.process.probe; upgrade Child.' })),
          error: 'Child node does not advertise node.process.probe',
        },
      }
    }

    try {
      const result = await this.options.probeDispatcher.probeNode(node.nodeId, {
        ports,
        projectId: this.options.projectId,
        sessionId: callerSessionId,
        signal,
      })
      const status = classifySlotFromProbe(result, ports)
      return {
        ...base,
        status,
        probe: {
          probedAt: result.probedAt,
          osProbeSupported: result.osProbeSupported,
          activeProcesses: result.activeProcesses,
          orphanedProcesses: result.orphanedProcesses,
          ports: result.ports,
        },
      }
    } catch (error) {
      if (signal.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      return {
        ...base,
        status: 'probe-unavailable',
        probe: {
          probedAt: new Date().toISOString(),
          osProbeSupported: false,
          activeProcesses: [],
          orphanedProcesses: [],
          ports: ports.map(port => ({ port, state: 'unknown', error: message })),
          error: message,
        },
      }
    }
  }

  /**
   * Atomically claim either a specific slot (`slotId`) or any free slot in a `pool`.
   * Serialized in-process so two concurrent sessions cannot claim the same slot.
   */
  async claim(options: {
    sessionId: string
    pool?: string
    slotId?: string
    device?: string
    note?: string
    signal: AbortSignal
  }): Promise<ResourceClaimResult> {
    let releaseGate!: () => void
    const previous = this.claimChain
    this.claimChain = new Promise<void>(resolve => { releaseGate = resolve })
    await previous
    try {
      options.signal.throwIfAborted()
      const config = await this.options.configStore.read()
      const candidatesConfig = config.slots.filter(slot => {
        if (options.slotId && slot.id !== options.slotId) return false
        if (options.pool && slot.pool !== options.pool) return false
        if (options.device) {
          const wanted = options.device.toLowerCase()
          const node = this.resolveNode(slot.device)
          const matchesRef = slot.device.toLowerCase() === wanted
          const matchesNode = node && (node.nodeId.toLowerCase() === wanted || node.displayName.toLowerCase() === wanted)
          if (!matchesRef && !matchesNode) return false
        }
        return true
      })

      if (!candidatesConfig.length) {
        return {
          ok: false,
          reason: options.slotId ? 'slot-not-found' : 'pool-not-found',
          ...(options.pool ? { pool: options.pool } : {}),
          ...(options.slotId ? { slotId: options.slotId } : {}),
          candidates: [],
          message: options.slotId
            ? `Resource slot "${options.slotId}" is not declared in v:config/resources.json.`
            : `No resource slots found for pool "${options.pool ?? ''}" in v:config/resources.json.`,
        }
      }

      // Idempotent re-claim if caller already holds one of the matching slots.
      for (const slot of candidatesConfig) {
        const existing = this.leasesBySlot.get(slot.id)
        if (existing && existing.sessionId === options.sessionId) {
          const node = this.resolveNode(slot.device)
          return {
            ok: true,
            alreadyHeld: true,
            leaseId: existing.leaseId,
            slotId: existing.slotId,
            pool: existing.pool,
            device: existing.device,
            resolvedNodeId: existing.resolvedNodeId,
            ...(node ? { deviceDisplayName: node.displayName, deviceRole: node.role } : {}),
            ports: slot.ports ?? [],
            ...(existing.note ? { note: existing.note } : {}),
          }
        }
      }

      const inspections = await Promise.all(
        candidatesConfig.map(slot => this.inspectOne(slot, options.sessionId, true, options.signal)),
      )
      const winner = inspections.find(item => item.status === 'free' && item.resolvedNodeId)
      if (!winner || !winner.resolvedNodeId) {
        return {
          ok: false,
          reason: 'no-free-slot',
          ...(options.pool ? { pool: options.pool } : {}),
          ...(options.slotId ? { slotId: options.slotId } : {}),
          candidates: inspections,
          message: `No free slot available (${inspections.map(item => `${item.id}:${item.status}`).join(', ')}).`,
        }
      }

      const lease: ResourceLeaseRecord = {
        leaseId: `lease_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        slotId: winner.id,
        pool: winner.pool,
        device: winner.device,
        resolvedNodeId: winner.resolvedNodeId,
        sessionId: options.sessionId,
        claimedAt: new Date().toISOString(),
        ...(options.note?.trim() ? { note: options.note.trim().slice(0, 200) } : {}),
      }
      this.leasesBySlot.set(lease.slotId, lease)
      this.leasesById.set(lease.leaseId, lease)

      return {
        ok: true,
        leaseId: lease.leaseId,
        slotId: lease.slotId,
        pool: lease.pool,
        device: lease.device,
        resolvedNodeId: lease.resolvedNodeId,
        ...(winner.deviceDisplayName ? { deviceDisplayName: winner.deviceDisplayName } : {}),
        ...(winner.deviceRole ? { deviceRole: winner.deviceRole } : {}),
        ports: winner.ports,
        ...(lease.note ? { note: lease.note } : {}),
      }
    } finally {
      releaseGate()
    }
  }

  release(options: { sessionId: string; leaseId?: string; slotId?: string }): {
    result: 'released' | 'not-held-by-caller'
    slotId?: string
    leaseId?: string
  } {
    let lease: ResourceLeaseRecord | undefined
    if (options.leaseId) lease = this.leasesById.get(options.leaseId)
    else if (options.slotId) lease = this.leasesBySlot.get(options.slotId)

    if (!lease || lease.sessionId !== options.sessionId) {
      return { result: 'not-held-by-caller' }
    }
    this.leasesById.delete(lease.leaseId)
    this.leasesBySlot.delete(lease.slotId)
    return { result: 'released', slotId: lease.slotId, leaseId: lease.leaseId }
  }

  releaseSession(sessionId: string): number {
    let released = 0
    for (const [slotId, lease] of this.leasesBySlot) {
      if (lease.sessionId === sessionId) {
        this.leasesBySlot.delete(slotId)
        this.leasesById.delete(lease.leaseId)
        released++
      }
    }
    return released
  }

  clearAll(): void {
    this.leasesBySlot.clear()
    this.leasesById.clear()
  }
}

function classifySlotFromProbe(probe: NodeProcessProbeResult, configuredPorts: readonly number[]): ResourceSlotStatus {
  if (configuredPorts.length === 0) return 'free'
  let hasExternal = false
  let hasActiveShadow = false
  let hasOrphanShadow = false
  let hasUnknown = false

  for (const port of probe.ports) {
    if (port.state === 'unknown') hasUnknown = true
    else if (port.state === 'occupied') {
      if (port.ownership === 'active-shadow') hasActiveShadow = true
      else if (port.ownership === 'orphaned-shadow') hasOrphanShadow = true
      else hasExternal = true
    }
  }

  if (hasActiveShadow) return 'active-shadow-busy'
  if (hasExternal) return 'external-busy'
  if (hasOrphanShadow) return 'orphaned-shadow-busy'
  if (hasUnknown) return 'probe-unavailable'
  return 'free'
}
