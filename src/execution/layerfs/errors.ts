import { ToolNoEffectError, ToolOutcomeUnknownError } from '../../tools/tool.ts'

/**
 * The 13 standardized LayerFS 2.x error codes from `@layerfs/node`.
 */
export const LAYERFS_ERROR_CODES = [
  'NotFound',
  'InvalidInput',
  'Unsupported',
  'Exists',
  'Conflict',
  'Dirty',
  'InUse',
  'Busy',
  'Capacity',
  'Unavailable',
  'Unresolved',
  'Failed',
  'Unknown',
] as const

export type LayerFSErrorCode = (typeof LAYERFS_ERROR_CODES)[number]

const LAYERFS_ERROR_CODE_SET = new Set<string>(LAYERFS_ERROR_CODES)

export function isLayerFSErrorCode(value: unknown): value is LayerFSErrorCode {
  return typeof value === 'string' && LAYERFS_ERROR_CODE_SET.has(value)
}

/**
 * Wire-serializable representation of a LayerFS 2.x error returned by the
 * worker process over NDJSON-RPC.
 */
export interface SerializedLayerFSError {
  name?: string
  code?: string
  message: string
  fix?: string
  attempted?: boolean
  fields?: Record<string, unknown>
}

export interface LayerFSErrorDetails {
  readonly layerfsCode: LayerFSErrorCode | string
  readonly fix?: string
  readonly attempted?: boolean
  readonly fields?: Readonly<Record<string, unknown>>
}

/**
 * Explicit not-found error for LayerFS file reads (e.g. `read` tool routing).
 * Subclasses ToolNoEffectError so callers know the operation had no side effect.
 */
export class LayerFSFileNotFoundError extends ToolNoEffectError implements LayerFSErrorDetails {
  readonly layerfsCode: LayerFSErrorCode | string
  readonly fix?: string
  readonly attempted?: boolean
  readonly fields?: Readonly<Record<string, unknown>>

  constructor(message: string, details?: Partial<LayerFSErrorDetails>, options?: ErrorOptions) {
    super(message, options)
    this.name = 'LayerFSFileNotFoundError'
    this.layerfsCode = details?.layerfsCode ?? 'NotFound'
    this.fix = details?.fix
    this.attempted = details?.attempted
    this.fields = details?.fields
  }
}

/**
 * Definite refusal / no-side-effect LayerFS 2.x error carrying structured code,
 * optional `fix` guidance, and flat extra fields (`commit`, `conflicts`, `matches`, etc.).
 */
export class LayerFSNoEffectError extends ToolNoEffectError implements LayerFSErrorDetails {
  readonly layerfsCode: LayerFSErrorCode | string
  readonly fix?: string
  readonly attempted?: boolean
  readonly fields?: Readonly<Record<string, unknown>>

  constructor(message: string, details: LayerFSErrorDetails, options?: ErrorOptions) {
    super(message, options)
    this.name = 'LayerFSNoEffectError'
    this.layerfsCode = details.layerfsCode
    this.fix = details.fix
    this.attempted = details.attempted
    this.fields = details.fields
  }
}

/**
 * Crash-safety / uncertain-outcome LayerFS 2.x error. Preserves coordination
 * reservations and prohibits blind replay.
 */
export class LayerFSOutcomeUnknownError extends ToolOutcomeUnknownError implements LayerFSErrorDetails {
  readonly layerfsCode: LayerFSErrorCode | string
  readonly fix?: string
  readonly attempted?: boolean
  readonly fields?: Readonly<Record<string, unknown>>

  constructor(message: string, details: LayerFSErrorDetails, options?: ErrorOptions) {
    super(message, options)
    this.name = 'LayerFSOutcomeUnknownError'
    this.layerfsCode = details.layerfsCode
    this.fix = details.fix
    this.attempted = details.attempted
    this.fields = details.fields
  }
}

export interface MapLayerFSErrorOptions {
  /** Whether the LayerFS call may have mutated state or executed commands. */
  mutating: boolean
  /** When true, `NotFound` maps to `LayerFSFileNotFoundError`. */
  fileRead?: boolean
  /** Optional path context for file read not-found messages. */
  filePath?: string
}

const DEFINITE_NO_EFFECT_CODES = new Set<LayerFSErrorCode>([
  'NotFound',
  'InvalidInput',
  'Unsupported',
  'Exists',
  'Conflict',
  'Dirty',
  'InUse',
  'Busy',
  'Capacity',
  'Unavailable',
  'Unresolved',
])

function formatErrorMessage(err: SerializedLayerFSError): string {
  const base = err.message?.trim() || (err.code ? `LayerFS error: ${err.code}` : 'LayerFS error')
  return err.fix?.trim() ? `${base} (fix: ${err.fix.trim()})` : base
}

/**
 * Serialize an arbitrary thrown error from `@layerfs/node` inside the worker
 * into a flat JSON-safe `SerializedLayerFSError`.
 */
export function serializeLayerFSError(error: unknown): SerializedLayerFSError {
  if (!error || typeof error !== 'object') {
    return { message: typeof error === 'string' ? error : String(error) }
  }
  const record = error as Record<string, unknown>
  const code = typeof record.code === 'string' ? record.code : undefined
  const fix = typeof record.fix === 'string' ? record.fix : undefined
  const attempted = typeof record.attempted === 'boolean' ? record.attempted : undefined
  const name = typeof record.name === 'string' ? record.name : undefined
  const message = typeof record.message === 'string' && record.message.length > 0
    ? record.message
    : code ? `LayerFS error: ${code}` : 'LayerFS error'

  const reserved = new Set(['name', 'message', 'stack', 'cause', 'code', 'fix', 'attempted'])
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (reserved.has(key) || value === undefined || typeof value === 'function' || typeof value === 'symbol') continue
    fields[key] = value
  }

  return {
    ...(name ? { name } : {}),
    ...(code ? { code } : {}),
    message,
    ...(fix ? { fix } : {}),
    ...(attempted !== undefined ? { attempted } : {}),
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
  }
}

/**
 * Maps a serialized LayerFS 2.x error into Shadow's crash-safety hierarchy:
 * - `NotFound` -> `LayerFSFileNotFoundError` (for file reads) or `LayerFSNoEffectError`
 * - Definite refusal codes (`InvalidInput`, `Unsupported`, `Exists`, `Conflict`,
 *   `Dirty`, `InUse`, `Busy`, `Capacity`, `Unavailable`, `Unresolved`) -> `LayerFSNoEffectError`
 *   (unless `attempted === true`, which escalates to `LayerFSOutcomeUnknownError`)
 * - `Unknown` -> `LayerFSOutcomeUnknownError`
 * - `Failed` -> `LayerFSNoEffectError` for pure reads; `LayerFSOutcomeUnknownError` for mutations/exec
 * - Unrecognized/missing code -> `LayerFSOutcomeUnknownError` for mutations; `LayerFSNoEffectError` for pure reads
 */
export function mapLayerFSError(
  error: SerializedLayerFSError,
  options: MapLayerFSErrorOptions,
): ToolNoEffectError | ToolOutcomeUnknownError {
  const code = error.code ?? 'Unknown'
  const details: LayerFSErrorDetails = {
    layerfsCode: code,
    ...(error.fix ? { fix: error.fix } : {}),
    ...(error.attempted !== undefined ? { attempted: error.attempted } : {}),
    ...(error.fields && Object.keys(error.fields).length > 0 ? { fields: error.fields } : {}),
  }

  if (code === 'Unknown' || error.attempted === true) {
    return new LayerFSOutcomeUnknownError(formatErrorMessage(error), details)
  }

  if (code === 'NotFound') {
    if (options.fileRead) {
      const msg = options.filePath
        ? `File not found in LayerFS branch: ${options.filePath}`
        : formatErrorMessage(error)
      return new LayerFSFileNotFoundError(msg, details)
    }
    return new LayerFSNoEffectError(formatErrorMessage(error), details)
  }

  if (isLayerFSErrorCode(code) && DEFINITE_NO_EFFECT_CODES.has(code)) {
    return new LayerFSNoEffectError(formatErrorMessage(error), details)
  }

  if (code === 'Failed') {
    return options.mutating
      ? new LayerFSOutcomeUnknownError(formatErrorMessage(error), details)
      : new LayerFSNoEffectError(formatErrorMessage(error), details)
  }

  return options.mutating
    ? new LayerFSOutcomeUnknownError(formatErrorMessage(error), details)
    : new LayerFSNoEffectError(formatErrorMessage(error), details)
}

export function getLayerFSErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  if (typeof record.layerfsCode === 'string') return record.layerfsCode
  if (typeof record.code === 'string') return record.code
  return undefined
}
