import { MAX_IMAGE_DATA_URL_BYTES, validatedImageFromDataUrl } from '../utils/image-input.ts'
import type { ExecutionReceiptV1 } from './contracts.ts'
import type { Executor } from './executor.ts'
import type { MediaReply, MediaRequest } from '../providers/native-media.ts'
import { MAX_MEDIA_REPLY_BYTES, mediaRequestSchema, parseMediaReply } from './filesystem/media-wire.ts'

export interface RemoteFilesystemTarget {
  readonly executor: Executor
  readonly nodeId: string
  readonly workdirId: string
  readonly sessionId: string
  readonly turnId: string
  readonly signal: AbortSignal
  readonly executionKey?: string
  readonly recovering?: boolean
}

export class RemoteFilesystemError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'RemoteFilesystemError'
  }
}

export type RemoteNodeTarget = Omit<RemoteFilesystemTarget, 'workdirId'>

export function executeRemoteFilesystemText(target: RemoteFilesystemTarget, operation: string, args: unknown, maxOutputBytes = Number.POSITIVE_INFINITY): Promise<string> {
  return executeRemoteText(target, target.workdirId, operation, args, maxOutputBytes)
}

export function executeRemoteNodeText(target: RemoteNodeTarget, operation: string, args: unknown, maxOutputBytes = Number.POSITIVE_INFINITY): Promise<string> {
  return executeRemoteText(target, undefined, operation, args, maxOutputBytes)
}

/** Images use the existing filesystem.read grant and never enter text paging. */
export async function executeRemoteFilesystemImage(target: RemoteFilesystemTarget, path: string) {
  target.signal.throwIfAborted()
  const output = await executeRemoteText(target, target.workdirId, 'filesystem.read', { path, kind: 'image' }, MAX_IMAGE_DATA_URL_BYTES, true)
  return validatedImageFromDataUrl(output)
}

/** Keep the original file on the Child; receive only the requested decoded media. */
export async function executeRemoteFilesystemMedia(
  target: RemoteFilesystemTarget, path: string, request: MediaRequest,
): Promise<MediaReply> {
  target.signal.throwIfAborted()
  const parsed = mediaRequestSchema.safeParse(request)
  if (!parsed.success) throw new RemoteFilesystemError('invalid-filesystem-args', 'Invalid media request.', false)
  const output = await executeRemoteText(target, target.workdirId, 'filesystem.read',
    { path, kind: 'media', request: parsed.data }, parsed.data.kind === 'metadata' ? 1024 : MAX_MEDIA_REPLY_BYTES, true)
  try {
    return parseMediaReply(output, parsed.data)
  } catch {
    throw new RemoteFilesystemError('invalid-media', 'Invalid remote media response.', false)
  }
}

async function executeRemoteText(
  target: RemoteNodeTarget,
  workdirId: string | undefined,
  operation: string,
  args: unknown,
  maxOutputBytes: number,
  stdoutOnly = false,
): Promise<string> {
  const createdAt = new Date()
  const jobId = crypto.randomUUID()
  const output: string[] = []
  let bytes = 0
  const controller = new AbortController()
  const signal = AbortSignal.any([target.signal, controller.signal])
  let terminal: ExecutionReceiptV1 | undefined
  for await (
    const event of target.executor.execute({
      version: 2,
      jobId,
      idempotencyKey: jobId,
      sessionId: target.sessionId,
      turnId: target.turnId,
      nodeId: target.nodeId,
      ...(workdirId === undefined ? {} : { workdirId }),
      operation,
      args,
      createdAt: createdAt.toISOString(),
      deadlineAt: new Date(createdAt.getTime() + 60_000).toISOString(),
    }, signal)
  ) {
    if (event.type === 'stdout' || (event.type === 'stderr' && !stdoutOnly)) {
      bytes += Buffer.byteLength(event.chunk)
      if (bytes > maxOutputBytes) {
        controller.abort()
        throw new RemoteFilesystemError('result-too-large', 'The remote result exceeded its size limit.', false)
      }
      output.push(event.chunk)
    }
    if ('receipt' in event) terminal = event.receipt
  }
  if (stdoutOnly) target.signal.throwIfAborted()
  if (!terminal || terminal.state !== 'completed') {
    throw new RemoteFilesystemError(
      terminal?.reason?.code ?? 'remote-operation-incomplete',
      terminal?.reason?.message ??
        `Remote filesystem operation ${operation} did not complete`,
      terminal?.reason?.retryable ?? true,
    )
  }
  return output.join('')
}

/** Search uses the existing filesystem.read grant and device-side confinement. */
export function executeRemoteFilesystemSearch(
  target: RemoteFilesystemTarget,
  path: string,
  search: import('./filesystem/search-text.ts').FilesystemSearch,
): Promise<string> {
  return executeRemoteFilesystemText(target, 'filesystem.read', { path, search }, 256 * 1024)
}
