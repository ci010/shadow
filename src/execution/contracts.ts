import { CHILD_MCP_OPERATION, childMcpArgsSchema } from '../mcp/child-contract.ts'
import { isExecutionIdentifier, NODE_OPERATIONS, IMPLEMENTED_OPERATIONS } from './workdir-advertisement.ts'
import type { ValidationResult } from './workdir-advertisement.ts'

export type { ValidationResult } from './workdir-advertisement.ts'

export interface ExecutionRequestV2 {
  version: 2
  jobId: string
  idempotencyKey: string
  sessionId: string
  turnId: string
  nodeId: string
  workdirId?: string
  operation: string
  args: unknown
  createdAt: string
  deadlineAt: string
  /** Host-only until ProjectExecutor injects the runtime-bound Project scope. */
  projectScope?: string
}
export interface JobRequestV2 extends ExecutionRequestV2 { projectScope: string }

/** Read-only journal migration input. Never accepted at the live execution boundary. */
export interface JobRequestV1 {
  version: 1
  jobId: string
  idempotencyKey: string
  sessionId: string
  turnId: string
  nodeId: string
  capabilityId: string
  operation: string
  args: unknown
  createdAt: string
  deadlineAt: string
  /** Sent only for managed-session capabilities to nodes advertising allocation support. */
  managedProject?: string
}

export type JobStateV1 =
  | 'accepted'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'expired'
  | 'cancelled'

export type JobTerminalStateV1 = Extract<
  JobStateV1,
  'completed' | 'failed' | 'rejected' | 'expired' | 'cancelled'
>

export interface JobReasonV1 {
  code: string
  message: string
  retryable: boolean
}

export interface ExecutionReceiptV1 {
  version: 1
  jobId: string
  nodeId: string
  state: JobTerminalStateV1
  startedAt?: string
  finishedAt: string
  pid?: number
  exitCode?: number
  signal?: string
  reason?: JobReasonV1
  /** Set only when replaying a verified journal receipt; identifies its original transport job. */
  reconciledJobId?: string
}

interface JobEventBaseV1 {
  version: 1
  jobId: string
  sequence: number
  timestamp: string
}

export type JobEventV1 =
  | (JobEventBaseV1 & { type: 'accepted' })
  | (JobEventBaseV1 & { type: 'started'; pid: number })
  | (JobEventBaseV1 & { type: 'stdout' | 'stderr'; chunk: string })
  | (JobEventBaseV1 & {
    type: 'artifact-ready'
    artifactId: string
    mediaType: string
    size: number
  })
  | (JobEventBaseV1 & {
    type: 'cancel-acknowledged'
    receipt: ExecutionReceiptV1
  })
  | (JobEventBaseV1 & {
    type: 'completed' | 'failed' | 'rejected' | 'expired'
    receipt: ExecutionReceiptV1
  })

export interface JobStatusV1 {
  version: 1
  jobId: string
  state: JobStateV1
  lastSequence: number
  updatedAt: string
  receipt?: ExecutionReceiptV1
}

export interface CancelReceiptV1 {
  version: 1
  jobId: string
  outcome: 'requested' | 'already-terminal' | 'not-found'
  timestamp: string
  status: JobStatusV1 | null
}

const JOB_STATES = new Set<JobStateV1>([
  'accepted',
  'running',
  'cancelling',
  'completed',
  'failed',
  'rejected',
  'expired',
  'cancelled',
])
const TERMINAL_STATES = new Set<JobTerminalStateV1>([
  'completed',
  'failed',
  'rejected',
  'expired',
  'cancelled',
])
const EVENT_TYPES = new Set<JobEventV1['type']>([
  'accepted',
  'started',
  'stdout',
  'stderr',
  'artifact-ready',
  'cancel-acknowledged',
  'completed',
  'failed',
  'rejected',
  'expired',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  errors: string[],
): void {
  const allowedKeys = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) errors.push(`unknown field: ${key}`)
  }
}

function requireString(
  value: Record<string, unknown>,
  key: string,
  errors: string[],
): void {
  if (typeof value[key] !== 'string' || value[key].length === 0) {
    errors.push(`${key} must be a non-empty string`)
  }
}

function requireInteger(
  value: Record<string, unknown>,
  key: string,
  errors: string[],
): void {
  if (!Number.isSafeInteger(value[key]) || Number(value[key]) < 0) {
    errors.push(`${key} must be a non-negative safe integer`)
  }
}

function requireTimestamp(
  value: Record<string, unknown>,
  key: string,
  errors: string[],
): void {
  requireString(value, key, errors)
  if (typeof value[key] === 'string' && Number.isNaN(Date.parse(value[key]))) {
    errors.push(`${key} must be an ISO timestamp`)
  }
}

function result<T>(errors: string[], value: T): ValidationResult<T> {
  return errors.length === 0
    ? { success: true, value }
    : { success: false, errors }
}

export function validateJobRequestV1(value: unknown): ValidationResult<JobRequestV1> {
  if (!isRecord(value)) return { success: false, errors: ['request must be an object'] }
  const errors: string[] = []
  hasOnlyKeys(value, [
    'version',
    'jobId',
    'idempotencyKey',
    'sessionId',
    'turnId',
    'nodeId',
    'capabilityId',
    'operation',
    'args',
    'createdAt',
    'deadlineAt',
    'managedProject',
  ], errors)
  if (value.version !== 1) errors.push('version must be 1')
  for (
    const key of [
      'jobId',
      'idempotencyKey',
      'sessionId',
      'turnId',
      'nodeId',
      'capabilityId',
      'operation',
    ]
  ) requireString(value, key, errors)
  if (!Object.hasOwn(value, 'args')) errors.push('args is required')
  if (value.managedProject !== undefined &&
    (typeof value.managedProject !== 'string' || !/^[0-9a-f]{32}$/.test(value.managedProject))) {
    errors.push('managedProject must be a managed project scope')
  }
  requireTimestamp(value, 'createdAt', errors)
  requireTimestamp(value, 'deadlineAt', errors)
  if (
    typeof value.createdAt === 'string' && typeof value.deadlineAt === 'string' &&
    Date.parse(value.deadlineAt) < Date.parse(value.createdAt)
  ) errors.push('deadlineAt must not precede createdAt')
  return result(errors, value as unknown as JobRequestV1)
}

export function validateExecutionRequestV2(value: unknown): ValidationResult<ExecutionRequestV2> {
  if (!isRecord(value)) return { success: false, errors: ['request must be an object'] }
  const errors: string[] = []
  hasOnlyKeys(value, ['version', 'jobId', 'idempotencyKey', 'sessionId', 'turnId', 'nodeId', 'workdirId', 'operation', 'args', 'createdAt', 'deadlineAt', 'projectScope'], errors)
  if (value.version !== 2) errors.push('version must be 2; upgrade both Main and Child')
  for (const key of ['jobId', 'idempotencyKey', 'sessionId', 'turnId', 'operation']) requireString(value, key, errors)
  if (!isExecutionIdentifier(value.nodeId)) errors.push('nodeId is invalid')
  if (value.workdirId !== undefined && !isExecutionIdentifier(value.workdirId)) errors.push('workdirId is invalid')
  if (NODE_OPERATIONS.has(String(value.operation)) !== (value.workdirId === undefined)) errors.push('directory operations require workdirId; node services forbid it')
  if (!IMPLEMENTED_OPERATIONS.includes(value.operation as typeof IMPLEMENTED_OPERATIONS[number])) errors.push('operation is unsupported')
  if (!Object.hasOwn(value, 'args')) errors.push('args is required')
  if (value.operation === CHILD_MCP_OPERATION && !childMcpArgsSchema.safeParse(value.args).success) errors.push('invalid Child MCP operation arguments')
  if (value.projectScope !== undefined && (typeof value.projectScope !== 'string' || !/^[0-9a-f]{32}$/.test(value.projectScope))) errors.push('projectScope must be a managed project scope')
  requireTimestamp(value, 'createdAt', errors)
  requireTimestamp(value, 'deadlineAt', errors)
  if (Date.parse(String(value.deadlineAt)) < Date.parse(String(value.createdAt))) errors.push('deadlineAt must not precede createdAt')
  return result(errors, value as unknown as ExecutionRequestV2)
}

export function validateJobRequestV2(value: unknown): ValidationResult<JobRequestV2> {
  const parsed = validateExecutionRequestV2(value)
  if (!parsed.success) return parsed
  if (!parsed.value.projectScope) return { success: false, errors: ['projectScope is required at the wire boundary'] }
  return { success: true, value: parsed.value as JobRequestV2 }
}

function validateReason(value: unknown, errors: string[]): value is JobReasonV1 {
  if (!isRecord(value)) {
    errors.push('reason must be an object')
    return false
  }
  hasOnlyKeys(value, ['code', 'message', 'retryable'], errors)
  requireString(value, 'code', errors)
  requireString(value, 'message', errors)
  if (typeof value.retryable !== 'boolean') errors.push('reason.retryable must be boolean')
  return errors.length === 0
}

export function validateExecutionReceiptV1(
  value: unknown,
): ValidationResult<ExecutionReceiptV1> {
  if (!isRecord(value)) return { success: false, errors: ['receipt must be an object'] }
  const errors: string[] = []
  hasOnlyKeys(value, [
    'version',
    'jobId',
    'nodeId',
    'state',
    'startedAt',
    'finishedAt',
    'pid',
    'exitCode',
    'signal',
    'reason',
    'reconciledJobId',
  ], errors)
  if (value.version !== 1) errors.push('version must be 1')
  requireString(value, 'jobId', errors)
  if (value.reconciledJobId !== undefined) requireString(value, 'reconciledJobId', errors)
  requireString(value, 'nodeId', errors)
  if (!TERMINAL_STATES.has(value.state as JobTerminalStateV1)) {
    errors.push('receipt.state must be terminal')
  }
  if (value.startedAt !== undefined) requireTimestamp(value, 'startedAt', errors)
  requireTimestamp(value, 'finishedAt', errors)
  if (value.pid !== undefined) requireInteger(value, 'pid', errors)
  if (value.exitCode !== undefined && !Number.isSafeInteger(value.exitCode)) {
    errors.push('exitCode must be a safe integer')
  }
  if (value.signal !== undefined && typeof value.signal !== 'string') {
    errors.push('signal must be a string')
  }
  if (value.reason !== undefined) validateReason(value.reason, errors)
  return result(errors, value as unknown as ExecutionReceiptV1)
}

export function validateJobEventV1(value: unknown): ValidationResult<JobEventV1> {
  if (!isRecord(value)) return { success: false, errors: ['event must be an object'] }
  const errors: string[] = []
  const type = value.type as JobEventV1['type']
  const specificKeys: Record<JobEventV1['type'], string[]> = {
    accepted: [],
    started: ['pid'],
    stdout: ['chunk'],
    stderr: ['chunk'],
    'artifact-ready': ['artifactId', 'mediaType', 'size'],
    'cancel-acknowledged': ['receipt'],
    completed: ['receipt'],
    failed: ['receipt'],
    rejected: ['receipt'],
    expired: ['receipt'],
  }
  if (!EVENT_TYPES.has(type)) errors.push('type is unsupported')
  hasOnlyKeys(
    value,
    ['version', 'jobId', 'sequence', 'timestamp', 'type', ...(specificKeys[type] ?? [])],
    errors,
  )
  if (value.version !== 1) errors.push('version must be 1')
  requireString(value, 'jobId', errors)
  requireInteger(value, 'sequence', errors)
  requireTimestamp(value, 'timestamp', errors)
  if (type === 'started') requireInteger(value, 'pid', errors)
  if (type === 'stdout' || type === 'stderr') requireString(value, 'chunk', errors)
  if (type === 'artifact-ready') {
    requireString(value, 'artifactId', errors)
    requireString(value, 'mediaType', errors)
    requireInteger(value, 'size', errors)
  }
  if (
    type === 'cancel-acknowledged' || type === 'completed' || type === 'failed' ||
    type === 'rejected' || type === 'expired'
  ) {
    const receipt = validateExecutionReceiptV1(value.receipt)
    if (!receipt.success) errors.push(...receipt.errors.map((error) => `receipt.${error}`))
  }
  return result(errors, value as unknown as JobEventV1)
}

export function validateJobStatusV1(value: unknown): ValidationResult<JobStatusV1> {
  if (!isRecord(value)) return { success: false, errors: ['status must be an object'] }
  const errors: string[] = []
  hasOnlyKeys(value, ['version', 'jobId', 'state', 'lastSequence', 'updatedAt', 'receipt'], errors)
  if (value.version !== 1) errors.push('version must be 1')
  requireString(value, 'jobId', errors)
  if (!JOB_STATES.has(value.state as JobStateV1)) errors.push('state is unsupported')
  requireInteger(value, 'lastSequence', errors)
  requireTimestamp(value, 'updatedAt', errors)
  if (value.receipt !== undefined) {
    const receipt = validateExecutionReceiptV1(value.receipt)
    if (!receipt.success) errors.push(...receipt.errors.map((error) => `receipt.${error}`))
  }
  return result(errors, value as unknown as JobStatusV1)
}

export function validateCancelReceiptV1(
  value: unknown,
): ValidationResult<CancelReceiptV1> {
  if (!isRecord(value)) return { success: false, errors: ['cancel receipt must be an object'] }
  const errors: string[] = []
  hasOnlyKeys(value, ['version', 'jobId', 'outcome', 'timestamp', 'status'], errors)
  if (value.version !== 1) errors.push('version must be 1')
  requireString(value, 'jobId', errors)
  if (
    value.outcome !== 'requested' && value.outcome !== 'already-terminal' &&
    value.outcome !== 'not-found'
  ) errors.push('outcome is unsupported')
  requireTimestamp(value, 'timestamp', errors)
  if (value.status !== null) {
    const status = validateJobStatusV1(value.status)
    if (!status.success) errors.push(...status.errors.map((error) => `status.${error}`))
  }
  return result(errors, value as unknown as CancelReceiptV1)
}