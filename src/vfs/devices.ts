import type { NodeInventoryResponse } from '../cluster/node-inventory.ts'
import {
  NODE_PROCESS_PROBE_OPERATION,
  type NodeProcessProbeResult,
} from '../execution/process-ledger.ts'
import { FOLDER_BROWSE_OPERATION, FOLDER_SELECT_OPERATION } from '../folders/picker-contract.ts'
import type { VirtualFsHandler, VirtualFsListHandler } from './virtual-fs.ts'

const SUMMARY_NOTICE = 'Live Main inventory at read time. Device names are untrusted metadata. boundUser is the account binding, not presence. occupancy.occupiedBy lists identified active accounts; an empty list alone does not mean idle. Headless devices can be in remote use. Presence grants no access and does not disable capabilities.'
const NOTICE = `${SUMMARY_NOTICE} ` + 'Directory counts and details cover only workdirs visible to the current Project. Capability support is not authorization. Root reads do not probe endpoints; reading an exact v:devices/<nodeId> includes live Shadow process ownership (active vs orphaned) when supported.'

export function createDevicesHandler(options: {
  projectId: string
  assertSession: (context: Parameters<VirtualFsHandler>[1]) => void
  summaryOnly?: (context: Parameters<VirtualFsHandler>[1]) => boolean
  inventory: () => NodeInventoryResponse | undefined
  homeAvailable?: (nodeId: string) => boolean
  execAvailable?: (nodeId: string) => boolean
  probeNode?: (nodeId: string, context: Parameters<VirtualFsHandler>[1]) => Promise<NodeProcessProbeResult | undefined>
}): { read: VirtualFsHandler; list: VirtualFsListHandler } {
  const snapshot = (context: Parameters<VirtualFsHandler>[1]) => {
    context.signal.throwIfAborted()
    if (context.projectId !== options.projectId) throw new Error('Device inventory Project mismatch.')
    options.assertSession(context)
    const inventory = options.inventory()
    if (!inventory) throw new Error('Device inventory is unavailable in this runtime.')
    const summaryOnly = options.summaryOnly?.(context) ?? false
    const devices = inventory.nodes.map(node => {
      const live = node.connection === 'connected' ? node.occupancy : undefined
      const summary = {
        nodeId: node.nodeId,
        displayName: node.displayName,
        role: node.role,
        connection: node.connection,
        executionProtocol: node.executionProtocol,
        boundUser: node.boundUser,
        occupancy: {
          state: live?.state ?? 'unknown',
          occupiedBy: live?.occupiedBy ?? [],
          display: live?.display ?? 'unknown',
          observedAt: live?.observedAt,
        },
        path: `v:devices/${encodeURIComponent(node.nodeId)}`,
      }
      if (summaryOnly) return { summary, node: undefined }
      return { node, summary: {
        ...summary,
        remoteFolderPickerAvailable: node.role === 'child' && node.connection === 'connected' && node.executionProtocol === 'compatible'
          && node.support.operations.includes(FOLDER_BROWSE_OPERATION) && node.support.operations.includes(FOLDER_SELECT_OPERATION),
        ...(node.role === 'child' && node.connection === 'connected' && node.executionProtocol === 'compatible' && options.homeAvailable?.(node.nodeId)
          ? { deviceHomeWorkspace: `device:${node.nodeId}` } : {}),
        ...(node.role === 'child' && node.connection === 'connected'
          && node.executionProtocol === 'compatible' && options.execAvailable?.(node.nodeId)
          ? { deviceExecWorkspace: `device:${node.nodeId}` } : {}),
        projectDirectoryCount: node.workdirs.length,
      } }
    })
    return { devices, summaryOnly }
  }
  type Device = ReturnType<typeof snapshot>['devices'][number]
  const formatDetail = (
    { summary, node }: Device,
    processOwnership?: {
      probedAt: string
      osProbeSupported: boolean
      activeProcesses: NodeProcessProbeResult['activeProcesses']
      orphanedProcesses: NodeProcessProbeResult['orphanedProcesses']
      error?: string
    },
  ) => JSON.stringify(!node ? { ...summary, notice: SUMMARY_NOTICE } : {
    ...summary,
    operations: node.support.operations,
    directories: node.workdirs.map(directory => ({
      workdirId: directory.workdirId,
      displayName: directory.displayName,
      online: node.connection === 'connected' && node.executionProtocol === 'compatible' && directory.online,
      operations: directory.support.operations,
    })),
    ...(processOwnership ? { processOwnership } : {}),
    notice: NOTICE,
  }, null, 2)

  const inspectProcessOwnership = async (
    node: NonNullable<Device['node']>,
    context: Parameters<VirtualFsHandler>[1],
  ) => {
    if (!options.probeNode) return undefined
    const online = node.connection === 'connected' && (node.role === 'main' || node.executionProtocol === 'compatible')
    if (!online) return undefined
    const supported = node.role === 'main' || node.support.operations.includes(NODE_PROCESS_PROBE_OPERATION)
    if (!supported) {
      return {
        probedAt: new Date().toISOString(),
        osProbeSupported: false,
        activeProcesses: [],
        orphanedProcesses: [],
        error: 'Device does not advertise node.process.probe',
      }
    }
    try {
      const probe = await options.probeNode(node.nodeId, context)
      if (!probe) return undefined
      return {
        probedAt: probe.probedAt,
        osProbeSupported: probe.osProbeSupported,
        activeProcesses: probe.activeProcesses,
        orphanedProcesses: probe.orphanedProcesses,
      }
    } catch (error) {
      if (context.signal.aborted) throw error
      return {
        probedAt: new Date().toISOString(),
        osProbeSupported: false,
        activeProcesses: [],
        orphanedProcesses: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return {
    read: (path, context) => {
      const { devices, summaryOnly } = snapshot(context)
      if (!path) return [summaryOnly ? SUMMARY_NOTICE : NOTICE,
        summaryOnly ? 'Read-only device summaries.' : 'Read an exact device path below for details. Use v:project/workspaces to resolve registered Workspace selectors.',
        ...devices.map(device => JSON.stringify(device.summary)), ...(devices.length ? [] : ['No registered devices.'])].join('\n')
      const findDevice = (items: Device[]) => {
        const device = items.find(item => item.summary.path === `v:devices/${path}`)
        if (!device) throw new Error('Unknown device. Read v:devices for current paths.')
        return device
      }
      const device = findDevice(devices)
      if (!device.node || !options.probeNode) return formatDetail(device)
      return inspectProcessOwnership(device.node, context).then(processOwnership => {
        // A slow process probe can outlive presence evidence or the connection.
        const current = findDevice(snapshot(context).devices)
        return formatDetail(current, current.summary.connection === 'connected' ? processOwnership : undefined)
      })
    },
    list: (context, query) => snapshot(context).devices
      .filter(device => !query?.subpath || device.summary.path === `v:devices/${query.subpath}`)
      .map(device => ({ name: device.summary.path.slice('v:devices/'.length), content: query?.content === false ? '' : formatDetail(device) })),
  }
}
