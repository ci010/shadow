import { COPY_READ, COPY_WRITE, executeCopyFilesystem } from './filesystem-copy.ts'
import { readImage } from '../utils/image-input.ts'
import { decodeNativeMedia } from '../video/native-media.ts'
import { MAX_MEDIA_REPLY_BYTES, mediaRequestSchema } from './filesystem/media-wire.ts'
import type { MediaRequest } from '../providers/native-media.ts'
import { parseFilesystemSearch, searchFilesystem, type FilesystemSearch } from './filesystem/search-text.ts'
import { workdirIdOf } from './workdir-contracts.ts'
import { isUtf8 } from 'node:buffer'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { lstat, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { isNotFoundError } from '../utils/runtime.ts'
import type { ExecutionRequestV2 } from './contracts.ts'
import type { LocalJobOperationHandler } from './local-executor.ts'
import { searchWorkspaceFiles, validFileSearchQuery } from './filesystem/search-files.ts'

export const FILESYSTEM_READ_OPERATION = 'filesystem.read'
export const FILESYSTEM_WRITE_OPERATION = 'filesystem.write'

export interface WorkdirBinding {
  readonly workdirId: string
  readonly rootPath: string
}

export interface CapabilityFilesystemOptions {
  readonly maxReadBytes?: number
  readonly maxWriteBytes?: number
}

export type CapabilityFilesystemErrorCode =
  | 'capability-denied'
  | 'invalid-filesystem-args'
  | 'path-denied'
  | 'file-not-found'
  | 'file-type-denied'
  | 'invalid-image'
  | 'invalid-media'
  | 'filesystem-result-too-large'
  | 'filesystem-io-failed'
  | 'file-search-unavailable'

export class CapabilityFilesystemError extends Error {
  constructor(
    readonly code: CapabilityFilesystemErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'CapabilityFilesystemError'
  }
}

const DEFAULT_MAX_READ_BYTES = 256 * 1024
const DEFAULT_MAX_WRITE_BYTES = 1024 * 1024

export class CapabilityFilesystem implements LocalJobOperationHandler {
  readonly #roots = new Map<string, string>()
  readonly #maxReadBytes: number
  readonly #maxWriteBytes: number

  constructor(
    bindings: readonly WorkdirBinding[],
    options: CapabilityFilesystemOptions = {},
  ) {
    this.#maxReadBytes = positiveInteger(
      options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
      'maxReadBytes',
    )
    this.#maxWriteBytes = positiveInteger(
      options.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES,
      'maxWriteBytes',
    )
    for (const binding of bindings) {
      if (!binding.workdirId || this.#roots.has(binding.workdirId)) {
        throw new TypeError(
          'Workdir capability IDs must be unique and non-empty',
        )
      }
      if (!isAbsolute(binding.rootPath)) {
        throw new TypeError('Workdir capability roots must be absolute paths')
      }
      this.#roots.set(binding.workdirId, resolve(binding.rootPath))
    }
  }

  handles(operation: string): boolean {
    return operation === COPY_READ || operation === COPY_WRITE || operation === FILESYSTEM_READ_OPERATION ||
      operation === FILESYSTEM_WRITE_OPERATION
  }

  async execute(request: ExecutionRequestV2, signal: AbortSignal): Promise<string> {
    const root = this.#roots.get(workdirIdOf(request))
    if (!root) {
      throw new CapabilityFilesystemError(
        'capability-denied',
        'Filesystem capability is not granted',
      )
    }
    signal.throwIfAborted()
    if (request.operation === COPY_READ || request.operation === COPY_WRITE) {
      try {
        return await executeCopyFilesystem(root, JSON.stringify([request.projectScope, request.sessionId, workdirIdOf(request)]), request.operation, request.args, signal)
      } catch (error) {
        signal.throwIfAborted()
        throw new CapabilityFilesystemError('filesystem-io-failed', error instanceof Error && !('code' in error) ? error.message : 'Copy filesystem operation failed')
      }
    }
    if (request.operation === FILESYSTEM_READ_OPERATION) {
      return await this.#read(root, request.args, signal)
    }
    if (request.operation === FILESYSTEM_WRITE_OPERATION) {
      return await this.#write(root, request.args, signal)
    }
    throw new CapabilityFilesystemError(
      'invalid-filesystem-args',
      'Filesystem operation is unsupported',
    )
  }

  async #read(
    root: string,
    value: unknown,
    signal: AbortSignal,
  ): Promise<string> {
    const args = parseReadArgs(value)
    const target = await resolveExistingTarget(root, args.path)
    if (args.within !== undefined) {
      const boundary = await resolveExistingTarget(root, args.within)
      if (escapesRoot(boundary, target)) throw pathDenied()
    }
    try {
      signal.throwIfAborted()
      const info = await stat(target)
      if (args.kind === 'media') {
        if (!info.isFile()) throw new CapabilityFilesystemError('file-type-denied', 'Media input must be a regular file.')
        let output: string
        try {
          output = JSON.stringify(await decodeNativeMedia(target, args.request, signal))
        } catch {
          signal.throwIfAborted()
          // Never forward Child paths or external decoder diagnostics.
          throw new CapabilityFilesystemError('invalid-media', 'Child media decode failed. Check the input, requested range and FFmpeg installation.')
        }
        signal.throwIfAborted()
        if (Buffer.byteLength(output) > MAX_MEDIA_REPLY_BYTES) throw resultTooLarge('read')
        return output
      }
      if (args.kind === 'image') {
        if (!info.isFile()) throw new CapabilityFilesystemError('file-type-denied', 'Image input must be a regular file.')
        try {
          return (await readImage(target, signal)).part.image_url.url
        } catch (error) {
          signal.throwIfAborted()
          // Do not expose Child absolute paths from native filesystem errors.
          if (error instanceof Error && !('code' in error)) {
            throw new CapabilityFilesystemError('invalid-image', error.message)
          }
          throw new CapabilityFilesystemError('filesystem-io-failed', 'Filesystem image read failed')
        }
      }
      if (args.kind === 'file' && !info.isFile()) throw new CapabilityFilesystemError('file-type-denied', 'Filesystem target must be a regular file')
      if (args.search !== undefined) {
        if (!info.isDirectory() && !info.isFile()) throw new CapabilityFilesystemError('file-type-denied', 'Search requires a file or directory')
        try {
          const output = await searchFilesystem(target, args.search, signal, await realpath(root))
          if (Buffer.byteLength(output) > this.#maxReadBytes) throw resultTooLarge('read')
          return output
        } catch (error) {
          if (error instanceof CapabilityFilesystemError || signal.aborted) throw error
          throw new CapabilityFilesystemError('file-search-unavailable', error instanceof Error ? error.message : 'Remote search failed')
        }
      }
      if (args.query !== undefined) {
        if (!info.isDirectory()) throw new CapabilityFilesystemError('file-type-denied', 'File search requires a directory')
        try {
          const output = JSON.stringify(await searchWorkspaceFiles(target, args.query, signal))
          if (new TextEncoder().encode(output).length > this.#maxReadBytes) throw resultTooLarge('read')
          return output
        } catch (error) {
          if (error instanceof CapabilityFilesystemError || signal.aborted) throw error
          throw new CapabilityFilesystemError('file-search-unavailable',
            error instanceof Error && 'code' in error && error.code === 'ENOENT'
              ? 'ripgrep (rg) is not installed on this device' : 'ripgrep file search failed')
        }
      }
      if (info.isDirectory()) {
        const entries: string[] = []
        for (const entry of await readdir(target, { withFileTypes: true })) {
          signal.throwIfAborted()
          entries.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
        }
        const output = entries.sort((left, right) => left.localeCompare(right))
          .join('\n')
        if (new TextEncoder().encode(output).length > this.#maxReadBytes) {
          throw resultTooLarge('read')
        }
        return output
      }
      if (!info.isFile()) {
        throw new CapabilityFilesystemError(
          'file-type-denied',
          'Filesystem target must be a regular file or directory',
        )
      }
      if (info.size > this.#maxReadBytes) throw resultTooLarge('read')
      const bytes = await readFile(target)
      signal.throwIfAborted()
      if (bytes.length > this.#maxReadBytes) throw resultTooLarge('read')
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof CapabilityFilesystemError) throw error
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error
      }
      if (error instanceof TypeError) {
        throw new CapabilityFilesystemError(
          'file-type-denied',
          'Filesystem read requires UTF-8 text',
        )
      }
      throw new CapabilityFilesystemError(
        'filesystem-io-failed',
        'Filesystem read failed',
      )
    }
  }

  async #write(
    root: string,
    value: unknown,
    signal: AbortSignal,
  ): Promise<string> {
    const args = parseWriteArgs(value)
    const bytes = new TextEncoder().encode(args.content)
    if (bytes.length > this.#maxWriteBytes) {
      throw resultTooLarge('write')
    }
    const target = await resolveWritableFile(root, args.path)
    try {
      signal.throwIfAborted()
      if (args.mode === 'append') {
        try {
          const existing = await readFile(target)
          if (!isUtf8(existing) || existing.includes(0)) throw new CapabilityFilesystemError('file-type-denied', 'Append requires UTF-8 text; original file unchanged')
        } catch (error) {
          if (!isNotFoundError(error)) throw error
        }
      }
      await writeFile(target, args.content, {
        flag: args.mode === 'append' ? 'a' : 'w',
      })
      signal.throwIfAborted()
      return `${bytes.length} bytes written`
    } catch (error) {
      if (error instanceof CapabilityFilesystemError) throw error
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error
      }
      throw new CapabilityFilesystemError(
        'filesystem-io-failed',
        'Filesystem write failed',
      )
    }
  }
}

export async function resolveExistingTarget(
  root: string,
  input: string,
): Promise<string> {
  const target = lexicalTarget(root, input, true)
  try {
    const [realRoot, realTarget] = await Promise.all([
      realpath(root),
      realpath(target),
    ])
    if (escapesRoot(realRoot, realTarget)) {
      throw pathDenied()
    }
    return realTarget
  } catch (error) {
    if (error instanceof CapabilityFilesystemError) throw error
    if (isNotFoundError(error)) {
      throw new CapabilityFilesystemError(
        'file-not-found',
        'Filesystem target was not found',
      )
    }
    throw pathDenied()
  }
}

async function resolveWritableFile(
  root: string,
  input: string,
): Promise<string> {
  const target = lexicalTarget(root, input)
  try {
    const [realRoot, realParent] = await Promise.all([
      realpath(root),
      realpath(dirname(target)),
    ])
    if (escapesRoot(realRoot, realParent)) throw pathDenied()
    try {
      const [targetInfo, realTarget] = await Promise.all([
        lstat(target),
        realpath(target),
      ])
      if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) throw pathDenied()
      if (escapesRoot(realRoot, realTarget)) throw pathDenied()
      return realTarget
    } catch (error) {
      if (error instanceof CapabilityFilesystemError) throw error
      if (!isNotFoundError(error)) throw pathDenied()
    }
    return target
  } catch (error) {
    if (error instanceof CapabilityFilesystemError) throw error
    throw pathDenied()
  }
}

function lexicalTarget(
  root: string,
  input: string,
  allowRoot = false,
): string {
  if (!input || isAbsolute(input) || input.includes('\0')) throw pathDenied()
  const target = resolve(root, input)
  if ((!allowRoot && target === root) || escapesRoot(root, target)) {
    throw pathDenied()
  }
  return target
}

function escapesRoot(root: string, target: string): boolean {
  const value = relative(root, target)
  return value === '..' || value.startsWith('../') ||
    value.startsWith('..\\') || isAbsolute(value)
}

function pathDenied(): CapabilityFilesystemError {
  return new CapabilityFilesystemError(
    'path-denied',
    'Filesystem path is outside the granted capability',
  )
}

type ReadArgs =
  | { path: string; within?: string; kind: 'media'; request: MediaRequest }
  | { path: string; within?: string; kind?: 'file' | 'image'; query?: string; search?: FilesystemSearch }

function parseReadArgs(value: unknown): ReadArgs {
  const candidate = recordWithKeys(value, ['path', 'query', 'within', 'kind', 'search', 'request'])
  if (typeof candidate.path !== 'string' || candidate.path.length === 0) {
    throw invalidArgs()
  }
  const within = candidate.within
  if (within !== undefined && (typeof within !== 'string' || !within)) throw invalidArgs()
  if (candidate.kind === 'media') {
    if ('query' in candidate || 'search' in candidate) throw invalidArgs()
    const request = mediaRequestSchema.safeParse(candidate.request)
    if (!request.success) throw invalidArgs()
    return { path: candidate.path, within, kind: 'media', request: request.data }
  }
  if ('request' in candidate) throw invalidArgs()
  let search: FilesystemSearch | undefined
  if (candidate.search !== undefined) {
    if (candidate.query !== undefined) throw invalidArgs()
    try { search = parseFilesystemSearch(candidate.search) } catch { throw invalidArgs() }
  }
  if (candidate.query !== undefined && !validFileSearchQuery(candidate.query)) throw invalidArgs()
  if (candidate.kind !== undefined && candidate.kind !== 'file' && candidate.kind !== 'image') throw invalidArgs()
  if (candidate.kind === 'image' && (candidate.query !== undefined || candidate.search !== undefined)) throw invalidArgs()
  return { path: candidate.path, within, ...(search ? { search } : {}), ...(candidate.kind === 'file' || candidate.kind === 'image' ? { kind: candidate.kind } : {}), ...(typeof candidate.query === 'string' ? { query: candidate.query } : {}) }
}

function parseWriteArgs(value: unknown): {
  path: string
  content: string
  mode: 'replace' | 'append'
} {
  const candidate = recordWithKeys(value, ['path', 'content', 'mode'])
  if (
    typeof candidate.path !== 'string' || candidate.path.length === 0 ||
    typeof candidate.content !== 'string' ||
    (
      candidate.mode !== undefined && candidate.mode !== 'replace' &&
      candidate.mode !== 'append'
    )
  ) throw invalidArgs()
  return {
    path: candidate.path,
    content: candidate.content,
    mode: candidate.mode === 'append' ? 'append' : 'replace',
  }
}

function recordWithKeys(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidArgs()
  }
  const candidate = value as Record<string, unknown>
  if (Object.keys(candidate).some((key) => !allowed.includes(key))) {
    throw invalidArgs()
  }
  return candidate
}

function invalidArgs(): CapabilityFilesystemError {
  return new CapabilityFilesystemError(
    'invalid-filesystem-args',
    'Filesystem operation arguments are invalid',
  )
}

function resultTooLarge(
  operation: 'read' | 'write',
): CapabilityFilesystemError {
  return new CapabilityFilesystemError(
    'filesystem-result-too-large',
    `Filesystem ${operation} exceeds the configured size limit`,
  )
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`)
  }
  return value
}
