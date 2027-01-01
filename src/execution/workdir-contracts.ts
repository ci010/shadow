import {
  EXECUTION_PROTOCOL_FEATURE, IMPLEMENTED_OPERATIONS, NODE_OPERATIONS, isExecutionRecord,
  validateExecutionSupport, type ExecutionSupport, type WorkdirAdvertisement,
} from './workdir-advertisement.ts'

export {
  COPILOT_IMPORT_OPERATION, EXECUTION_PROTOCOL_FEATURE, IMPLEMENTED_OPERATIONS, NODE_OPERATIONS,
  isExecutionIdentifier, validateExecutionSupport, validateWorkdirAdvertisement,
  type ExecutionSupport, type WorkdirAdvertisement,
} from './workdir-advertisement.ts'

const SHELL_OPERATIONS = new Set(['process.execute', 'workdir.process.execute', 'workdir.process.execute-once', 'workdir.process.reconcile'])

export class ExecutionAdmissionError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'ExecutionAdmissionError' }
}
export function assertExecutionProtocol(features: readonly string[] | undefined): void {
  if (!features?.includes(EXECUTION_PROTOCOL_FEATURE)) throw new ExecutionAdmissionError('execution-upgrade-required', 'Remote execution requires the workdir protocol. Upgrade both Main and Child; no downgrade is supported.')
}
/** Pure live support admission, before journal claims or side effects. */
export function assertExecutionSupported(request: { nodeId: string; workdirId?: string; operation: string; args: unknown; createdAt: string; deadlineAt: string }, workdirs: readonly WorkdirAdvertisement[], nodeSupport: ExecutionSupport): void {
  if (!IMPLEMENTED_OPERATIONS.includes(request.operation as typeof IMPLEMENTED_OPERATIONS[number])) throw new ExecutionAdmissionError('unsupported-operation', `Unsupported operation: ${request.operation}`)
  const nodeOperation = NODE_OPERATIONS.has(request.operation)
  if (nodeOperation !== (request.workdirId === undefined)) throw new ExecutionAdmissionError('invalid-address', 'Directory operations require workdirId; node services forbid it')
  const workdir = request.workdirId === undefined ? undefined : workdirs.find(w => w.nodeId === request.nodeId && w.workdirId === request.workdirId && w.online)
  if (!nodeOperation && !workdir) throw new ExecutionAdmissionError('workdir-unavailable', 'The exact workdir is missing, offline or withdrawn')
  const support = workdir?.support ?? nodeSupport
  const valid = validateExecutionSupport(support, nodeOperation ? 'node' : 'workdir')
  if (!valid.success || !support.operations.includes(request.operation)) throw new ExecutionAdmissionError('unsupported-operation', 'No live support for this operation on the selected directory/device')
  const shell = SHELL_OPERATIONS.has(request.operation) ? support.shell : undefined
  const args = isExecutionRecord(request.args) ? request.args : {}
  if (args.lifetime !== undefined && (args.lifetime !== 'until-exit' || !shell?.untilExit || !['workdir.process.execute-once', 'workdir.process.reconcile'].includes(request.operation))) throw new ExecutionAdmissionError('execution-upgrade-required', 'Until-exit shell execution requires explicit Child support; upgrade both peers')
  if (shell && ((shell.maxInputBytes && Buffer.byteLength(JSON.stringify(request.args) ?? '', 'utf8') > shell.maxInputBytes) ||
    (shell.maxDeadlineMs && Date.parse(request.deadlineAt) - Date.parse(request.createdAt) > shell.maxDeadlineMs) ||
    (args.shell !== undefined && !shell.shells.includes(String(args.shell))))) throw new ExecutionAdmissionError('operation-conditions-denied', 'Request exceeds shell support limits')
}
export function workdirIdOf(request: { workdirId?: string }): string {
  if (!request.workdirId) throw new ExecutionAdmissionError('workdir-required', 'This operation requires a directory workdirId')
  return request.workdirId
}
