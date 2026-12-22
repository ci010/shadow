import { createHash } from 'node:crypto'
import { permissionBroker } from './broker.ts'
import type { PermissionResource } from './contract.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { ToolNoEffectError } from '../tools/tool.ts'

/** Keep once approvals local to an operation. Subscribe before prompting so a
 * revoke during a second prompt, FIFO wait or dispatch cancels the same work. */
export class DeviceOperation {
  private readonly broker = permissionBroker()
  private readonly resources: PermissionResource[] = []
  private readonly cancellation = new AbortController()
  private readonly unsubscribe?: () => void
  readonly signal: AbortSignal

  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, this.cancellation.signal])
    this.unsubscribe = this.broker?.onRevoke(resource => {
      if (this.resources.some(r => r.capability === resource.capability && r.deviceId === resource.deviceId &&
        r.resourceId === resource.resourceId && r.projectId === resource.projectId)) this.cancellation.abort()
    })
  }

  async request(resource: PermissionResource, projectId: string): Promise<boolean> {
    this.signal.throwIfAborted()
    if (!this.broker || !projectId) return false
    this.resources.push(resource)
    const allowed = await this.broker.request(resource, { projectId, signal: this.signal })
    if (allowed) this.signal.throwIfAborted()
    return allowed
  }

  close(): void { this.unsubscribe?.() }
}

export function desktopResource(deviceId: string, capability: 'desktop.control' | 'clipboard.read'): PermissionResource {
  return {
    deviceId, capability,
    resourceId: createHash('sha256').update(JSON.stringify(['agent-desktop', deviceId])).digest('hex'),
    label: capability === 'desktop.control' ? 'Control the full desktop, including screenshots, input, application launch and clipboard writes' : 'Read desktop clipboard',
  }
}

// Combined clipboard tools may default to read. Only explicit write-only
// operations are exempt; include compound desktop action lists as well.
function readsClipboard(name: string, args: Record<string, unknown>): boolean {
  if (/clipboard/i.test(name)) {
    if (/read|get/i.test(name)) return true
    if (/^(?:desktop[_-]?)?(?:clipboard[_-]?(write|set|clear)|(write|set|clear)[_-]?clipboard)$/i.test(name)) return false
    const selectors = [args.action, args.operation, args.mode, args.command].filter(value => value !== undefined)
    return selectors.length !== 1 || typeof selectors[0] !== 'string' || !/^(write|set|clear)$/i.test(selectors[0]) || /clipboard/i.test(JSON.stringify(args.actions ?? []))
  }
  return /clipboard/i.test(JSON.stringify(args))
}

export async function withDesktopPermission<T>(context: ExecutionContext, name: string, args: Record<string, unknown>,
  dispatch: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deviceId = context.remoteWorkdir ? context.remoteWorkdir.nodeId : 'main'
  if (!deviceId || (context.remoteWorkdir && deviceId === 'main') || !context.projectId) throw new ToolNoEffectError('Desktop device or Project unavailable')
  const operation = new DeviceOperation(AbortSignal.any([context.signal, context.tools.dynamicSignal, context.tools.ownerSignal]))
  try {
    if (!await operation.request(desktopResource(deviceId, 'desktop.control'), context.projectId)) throw new ToolNoEffectError('Desktop control permission denied')
    if (readsClipboard(name, args) && !await operation.request(desktopResource(deviceId, 'clipboard.read'), context.projectId)) throw new ToolNoEffectError('Clipboard read permission denied')
    operation.signal.throwIfAborted()
    const result = await dispatch(operation.signal)
    operation.signal.throwIfAborted()
    return result
  } finally { operation.close() }
}
