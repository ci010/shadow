import { z } from 'zod'
import {
  RESOURCE_POOL_CONFIG_VERSION,
  ResourcePoolsConfigSchema,
  type ResourcePoolConfigStore,
  type ResourcePoolManager,
  type ResourcePoolsConfig,
} from '../execution/resource-pools.ts'
import type { VirtualFsHandler, VirtualFsListHandler, VirtualFsWriteHandler } from './virtual-fs.ts'

const RESOURCES_NOTICE = [
  'Project declarative Resource Pools. Slots are declared in v:config/resources.json.',
  'Status distinguishes free, held (leased by a Shadow session), active-shadow-busy, orphaned-shadow-busy (prior crashed Shadow runtime), external-busy (user/non-Shadow process), device-offline, and probe-unavailable.',
  'Use invoke_tool("resource_claim", { pool }) to atomically claim an available slot and invoke_tool("resource_release", { lease_id }) when done. Leases auto-release when the owning session sleeps, completes, or stops.',
].join(' ')

const MAX_READ_SNAPSHOTS = 64

export function createResourcesVfsHandler(options: {
  projectId: string
  manager: ResourcePoolManager
}): { read: VirtualFsHandler; list: VirtualFsListHandler } {
  const assertProject = (context: Parameters<VirtualFsHandler>[1]) => {
    context.signal.throwIfAborted()
    if (context.projectId !== options.projectId) throw new Error('Resource pool Project mismatch.')
  }

  return {
    read: async (subpath, context) => {
      assertProject(context)
      if (!subpath) {
        const slots = await options.manager.inspectSlots({
          callerSessionId: context.sessionId,
          probe: true,
          signal: context.signal,
        })
        if (!slots.length) {
          return `${RESOURCES_NOTICE}\n\nNo resource pools declared yet. Configure slots in v:config/resources.json (e.g., pool "augloop" across devices with ports [6010, 40400]).`
        }
        const byPool = new Map<string, typeof slots>()
        for (const slot of slots) {
          const list = byPool.get(slot.pool) ?? []
          list.push(slot)
          byPool.set(slot.pool, list)
        }
        const lines: string[] = [RESOURCES_NOTICE, '']
        for (const [pool, poolSlots] of byPool) {
          lines.push(`Pool: ${pool} (read v:resources/pools/${encodeURIComponent(pool)})`)
          for (const slot of poolSlots) {
            const holder = slot.lease
              ? ` lease=${slot.lease.sessionId}${slot.lease.ownedByCaller ? ' (yours)' : ''}`
              : ''
            const portsSummary = slot.ports.length ? ` ports=[${slot.ports.join(',')}]` : ''
            lines.push(`  - ${slot.id} [status=${slot.status}] device=${slot.deviceDisplayName ?? slot.device}${portsSummary}${holder} -> v:resources/slots/${encodeURIComponent(slot.id)}`)
          }
        }
        lines.push('', 'Read v:resources/leases/mine for your active leases.')
        return lines.join('\n')
      }

      if (subpath === 'leases/mine') {
        return JSON.stringify(options.manager.listLeases(context.sessionId), null, 2)
      }

      if (subpath.startsWith('pools/')) {
        const pool = decodeURIComponent(subpath.slice('pools/'.length))
        const slots = await options.manager.inspectSlots({
          callerSessionId: context.sessionId,
          pool,
          probe: true,
          signal: context.signal,
        })
        if (!slots.length) throw new Error(`Unknown resource pool "${pool}". Read v:resources for declared pools.`)
        return JSON.stringify({ pool, slots }, null, 2)
      }

      if (subpath.startsWith('slots/')) {
        const slotId = decodeURIComponent(subpath.slice('slots/'.length))
        const slots = await options.manager.inspectSlots({
          callerSessionId: context.sessionId,
          slotId,
          probe: true,
          signal: context.signal,
        })
        if (!slots.length) throw new Error(`Unknown resource slot "${slotId}". Read v:resources for declared slots.`)
        return JSON.stringify(slots[0], null, 2)
      }

      throw new Error('Unknown v:resources path. Read v:resources, v:resources/pools/<pool>, v:resources/slots/<id>, or v:resources/leases/mine.')
    },
    list: async (context, query) => {
      assertProject(context)
      const config = await options.manager.readConfig()
      const pools = [...new Set(config.slots.map(slot => slot.pool))]
      const entries: { name: string; content: string }[] = [
        ...pools.map(pool => ({ name: `pools/${encodeURIComponent(pool)}`, content: '' })),
        ...config.slots.map(slot => ({ name: `slots/${encodeURIComponent(slot.id)}`, content: '' })),
        { name: 'leases/mine', content: query?.content === false ? '' : JSON.stringify(options.manager.listLeases(context.sessionId)) },
      ]
      if (query?.subpath) {
        return entries.filter(entry => entry.name === query.subpath || entry.name.startsWith(`${query.subpath}/`))
      }
      return entries
    },
  }
}

export function createResourceConfigVfsHandler(options: {
  projectId: string
  configStore: ResourcePoolConfigStore
  canWrite?: (context: Parameters<VirtualFsHandler>[1]) => boolean
}): { read: VirtualFsHandler; write: VirtualFsWriteHandler } {
  const snapshots = new Map<string, string>()
  const sessionKey = (context: Parameters<VirtualFsHandler>[1]) => `${context.projectId}:${context.sessionId}`

  const formatDocument = (config: ResourcePoolsConfig) => JSON.stringify({
    revision: options.configStore.revision(config),
    version: config.version,
    slots: config.slots,
  }, null, 2)

  const authorize = (subpath: string, context: Parameters<VirtualFsHandler>[1], writing = false) => {
    context.signal.throwIfAborted()
    if (context.projectId !== options.projectId) throw new Error('Resource config Project mismatch.')
    if (subpath !== 'resources.json') throw new Error('Unknown resource configuration path. Use v:config/resources.json.')
    if (writing) {
      if (context.tools.executionMode === 'call') throw new Error('Resource configuration writes are unavailable in call mode.')
      if (options.canWrite && !options.canWrite(context)) throw new Error('Resource configuration writes require an authorized owner session.')
    }
  }

  const read: VirtualFsHandler = async (subpath, context) => {
    authorize(subpath, context)
    const config = await options.configStore.read()
    const text = formatDocument(config)
    const key = sessionKey(context)
    snapshots.delete(key)
    snapshots.set(key, text)
    if (snapshots.size > MAX_READ_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!)
    return text
  }

  const write: VirtualFsWriteHandler = async (subpath, request, context) => {
    authorize(subpath, context, true)
    let text = request.content
    if (request.match !== undefined) {
      const snapshot = snapshots.get(sessionKey(context))
      if (!snapshot) throw new Error('Read v:config/resources.json in this session before an exact edit.')
      if (!request.match || !snapshot.includes(request.match)) throw new Error('Exact match string not found in resource configuration.')
      const index = snapshot.indexOf(request.match)
      if (!request.replaceAll && snapshot.indexOf(request.match, index + request.match.length) !== -1) {
        throw new Error('Resource configuration match is ambiguous; include more context or use flag "g".')
      }
      text = request.replaceAll
        ? snapshot.replaceAll(request.match, () => request.content)
        : snapshot.slice(0, index) + request.content + snapshot.slice(index + request.match.length)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('Invalid JSON in resource configuration; no configuration was saved.')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Resource configuration must be a JSON object with revision, version (1), and slots.')
    }
    const obj = parsed as Record<string, unknown>
    const current = await options.configStore.read()
    const currentRev = options.configStore.revision(current)
    if (typeof obj.revision !== 'string' || obj.revision !== currentRev) {
      throw new Error('Resource configuration revision conflict; reread v:config/resources.json before writing.')
    }

    let validated: ResourcePoolsConfig
    try {
      validated = ResourcePoolsConfigSchema.parse({
        version: obj.version ?? RESOURCE_POOL_CONFIG_VERSION,
        slots: obj.slots,
      })
    } catch (error) {
      if (error instanceof z.ZodError) {
        const detail = error.issues.map(issue => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ')
        throw new Error(`Invalid resource pool configuration (${detail}).`)
      }
      throw error
    }

    const nextRev = await options.configStore.write(validated)
    const nextText = formatDocument(validated)
    snapshots.set(sessionKey(context), nextText)
    return `Success: resource pool config saved (${validated.slots.length} slot(s)). Revision: ${nextRev}. Read v:resources to inspect live slot availability.`
  }

  return { read, write }
}
