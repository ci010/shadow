export type ValidationResult<T> =
  | { success: true; value: T }
  | { success: false; errors: string[] }

/** Supported implementation features, never Project permission or an independent capability. */
export interface ExecutionSupport {
  operations: string[]
  shell?: { shells: string[]; maxInputBytes?: number; maxDeadlineMs?: number; untilExit?: boolean }
}

/** Directory binding advertisement. The owning device alone knows its actual root. */
export interface WorkdirAdvertisement {
  version: 2
  nodeId: string
  workdirId: string
  displayName: string
  displayPath?: string
  /** Device-native OS metadata only; never inferred from an opaque display path. */
  platform?: typeof PLATFORMS[number]
  online: boolean
  support: ExecutionSupport
}

export const EXECUTION_PROTOCOL_FEATURE = 'workdir-execution-v2'
export const COPILOT_IMPORT_OPERATION = 'copilot.import.read'
export const IMPLEMENTED_OPERATIONS = [
  COPILOT_IMPORT_OPERATION,
  'process.execute', 'filesystem.read', 'filesystem.write', 'filesystem.copy.read', 'filesystem.copy.write', 'workdir.git.status',
  'browser.state', 'workdir.mcp', 'workdir.git.diff', 'workdir.identity', 'workdir.process.execute',
  'workdir.process.execute-once', 'workdir.process.reconcile', 'workdir.git.derive',
  'workdir.session.allocate', 'owner.folder.browse', 'owner.folder.select', 'layerfs.service', 'node.process.probe',
] as const
export const NODE_OPERATIONS = new Set(['process.execute', 'workdir.session.allocate', 'owner.folder.browse', 'owner.folder.select', 'layerfs.service', 'node.process.probe'])
const SHELLS = ['cmd', 'sh', 'bash', 'git-bash', 'powershell', 'pwsh']
const PLATFORMS = ['aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd'] as const
export const isExecutionIdentifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)
export const isExecutionRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function keys(v: Record<string, unknown>, allowed: string[], errors: string[]) {
  for (const key of Object.keys(v)) if (!allowed.includes(key)) errors.push(`unknown field: ${key}`)
}
function text(v: unknown, max: number) {
  return typeof v === 'string' && !!v.trim() && v.length <= max && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(v)
}
function result<T>(value: unknown, errors: string[]): ValidationResult<T> {
  return errors.length ? { success: false, errors } : { success: true, value: structuredClone(value) as T }
}
export function validateExecutionSupport(value: unknown, scope?: 'node' | 'workdir'): ValidationResult<ExecutionSupport> {
  if (!isExecutionRecord(value)) return { success: false, errors: ['support must be an object'] }
  const errors: string[] = []
  keys(value, ['operations', 'shell'], errors)
  if (!Array.isArray(value.operations) || new Set(value.operations).size !== value.operations.length || value.operations.some(op => !IMPLEMENTED_OPERATIONS.includes(op))) errors.push('operations must be unique implemented operations')
  else if (scope && value.operations.some(op => NODE_OPERATIONS.has(op) !== (scope === 'node'))) errors.push('operation does not match directory/node addressing')
  if (value.shell !== undefined) {
    if (!isExecutionRecord(value.shell)) errors.push('shell must be an object')
    else {
      keys(value.shell, ['shells', 'maxInputBytes', 'maxDeadlineMs', 'untilExit'], errors)
      if (!Array.isArray(value.shell.shells) || !value.shell.shells.length || value.shell.shells.some(s => !SHELLS.includes(s)) || new Set(value.shell.shells).size !== value.shell.shells.length) errors.push('shells are invalid')
      if (value.shell.untilExit !== undefined && typeof value.shell.untilExit !== 'boolean') errors.push('untilExit must be boolean')
      for (const key of ['maxInputBytes', 'maxDeadlineMs']) if (value.shell[key] !== undefined && (!Number.isSafeInteger(value.shell[key]) || Number(value.shell[key]) < 1 || Number(value.shell[key]) > 16_777_216)) errors.push(`${key} is out of bounds`)
    }
  }
  return result(value, errors)
}
export function validateWorkdirAdvertisement(value: unknown): ValidationResult<WorkdirAdvertisement> {
  if (!isExecutionRecord(value)) return { success: false, errors: ['workdir must be an object'] }
  const errors: string[] = []
  keys(value, ['version', 'nodeId', 'workdirId', 'displayName', 'displayPath', 'platform', 'online', 'support'], errors)
  if (value.version !== 2) errors.push('workdir version must be 2; upgrade both peers')
  if (!isExecutionIdentifier(value.nodeId) || !isExecutionIdentifier(value.workdirId)) errors.push('workdir identifiers are invalid')
  if (!text(value.displayName, 256)) errors.push('displayName is invalid')
  if (value.displayPath !== undefined && !text(value.displayPath, 4096)) errors.push('displayPath is invalid')
  if (value.platform !== undefined && (typeof value.platform !== 'string' || !(PLATFORMS as readonly string[]).includes(value.platform))) errors.push('platform is invalid')
  if (typeof value.online !== 'boolean') errors.push('online must be boolean')
  const support = validateExecutionSupport(value.support, 'workdir')
  if (!support.success) errors.push(...support.errors)
  return result(value, errors)
}
