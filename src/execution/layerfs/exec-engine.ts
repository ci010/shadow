import { createHash } from 'node:crypto'
import { ToolOutcomeUnknownError } from '../../tools/tool.ts'
import type { LayerFSClient, WorkspaceExecReceipt } from './client.ts'
import { getLayerFSErrorCode } from './errors.ts'
import { validateV2MutationReceipt } from './publication-receipt.ts'

export interface LayerFSExecTarget {
  runtimeId: string
  projectRef: string
  branch: string
  machine: string
  sandboxMode: 'sandbox' | 'host'
  image?: string
}

export interface LayerFSExecRequest {
  command: string
  cwd?: string
  env?: Record<string, string>
  /** Maximum bytes to collect per stream (inline + spill). Default 1 MiB. */
  outputLimitBytes?: number
  /** Optional hook invoked when `workspace.exec` emits its `exec` ID. */
  onExecStart?: (execId: string) => void
  /** Optional hook invoked with collected stdout/stderr text after command exit. */
  onOutput?: (text: string) => void
  signal?: AbortSignal
}

export interface LayerFSExecResult {
  exitCode: number
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  cancelled: boolean
  execId?: string
  commit?: string
  sandbox?: string
  workspace: string
}

const DEFAULT_OUTPUT_LIMIT = 1024 * 1024 // 1 MiB
const DEFAULT_SANDBOX_CAPACITY = 16
const MAX_SANDBOX_SPILLOVER = 8

function sandboxPoolName(runtimeId: string, image: string, index: number): string {
  const imageHash = createHash('sha256').update(image).digest('hex').slice(0, 8)
  const cleanRuntime = runtimeId.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32)
  const base = `shadow-${cleanRuntime}-${imageHash}`
  return index === 0 ? base : `${base}-${index + 1}`
}

async function ensureNamedSandbox(
  client: LayerFSClient,
  name: string,
  machine: string,
  image: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const existing = await client.sandbox.get(name, undefined, { signal })
    if (existing && (existing.state === 'ready' || existing.state === 'running')) {
      return
    }
  } catch (error) {
    if (getLayerFSErrorCode(error) !== 'NotFound') {
      throw error
    }
  }
  try {
    await client.sandbox.create(
      name,
      { machine, image, workspaces: DEFAULT_SANDBOX_CAPACITY },
      { signal },
    )
  } catch (error) {
    // Concurrent caller may have created the same pooled sandbox.
    if (getLayerFSErrorCode(error) !== 'Exists') {
      throw error
    }
  }
}

async function readSpillFileBounded(
  client: LayerFSClient,
  sandboxName: string,
  filePath: string,
  limitBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const chunkSize = Math.min(262_144, Math.max(4096, limitBytes))
  const parts: Uint8Array[] = []
  let collected = 0
  let truncated = false

  while (collected < limitBytes) {
    const remaining = limitBytes - collected
    const page = await client.sandbox.files(sandboxName, filePath, {
      byte_offset: collected,
      byte_length: Math.min(chunkSize, remaining),
    })
    const bytes = page.bytes
      ? page.bytes
      : typeof page.text === 'string'
        ? new TextEncoder().encode(page.text)
        : typeof page.content === 'string'
          ? new TextEncoder().encode(page.content)
          : new Uint8Array(0)
    if (bytes.length > 0) {
      parts.push(bytes)
      collected += bytes.length
    }
    if (page.eof === true || bytes.length === 0) {
      break
    }
    if (collected >= limitBytes) {
      truncated = true
      break
    }
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.length
  }
  return {
    text: Buffer.from(merged.buffer, merged.byteOffset, merged.byteLength).toString('utf8'),
    truncated,
  }
}

/**
 * Executes a shell command in a LayerFS 2.x branch workspace with:
 * - Named Sandbox pooling per `(runtimeId, machine, image)` and automatic `-2`, `-3`, ...
 *   rollover on `Capacity` (default K=16 workspaces per Store daemon).
 * - Host mount routing (`{ host: true }`) for `sandboxMode === 'host'`.
 * - Real-time `on_progress` `exec` ID capture + cgroup-backed `workspace.cancel(ws, { exec })`.
 * - Bounded `sandbox.files` spill file collection **before** `workspace.unmount(ws)`.
 * - Automatic `workspace.commit` checkpoint even when `exit_code !== 0`.
 * - Guaranteed `workspace.unmount(ws)` (never `discard: true`); unmount failure raises
 *   `ToolOutcomeUnknownError`.
 */
export async function executeLayerFSCommand(
  client: LayerFSClient,
  target: LayerFSExecTarget,
  request: LayerFSExecRequest,
): Promise<LayerFSExecResult> {
  const outputLimit = Math.max(1024, request.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT)

  let mountedWorkspace: string | undefined
  let mountedSandbox: string | undefined

  if (target.sandboxMode === 'host') {
    const mounted = await client.workspace.mount(
      target.projectRef,
      target.branch,
      { host: true },
      { signal: request.signal },
    )
    mountedWorkspace = mounted.workspace
    mountedSandbox = mounted.sandbox
  } else {
    if (!target.image) {
      throw new Error('Sandbox image is required for sandboxMode="sandbox".')
    }
    let lastCapacityError: unknown
    for (let idx = 0; idx < MAX_SANDBOX_SPILLOVER; idx++) {
      const candidate = sandboxPoolName(target.runtimeId, target.image, idx)
      await ensureNamedSandbox(client, candidate, target.machine, target.image, request.signal)
      try {
        const mounted = await client.workspace.mount(
          target.projectRef,
          target.branch,
          { sandbox: candidate },
          { signal: request.signal },
        )
        mountedWorkspace = mounted.workspace
        mountedSandbox = mounted.sandbox ?? candidate
        lastCapacityError = undefined
        break
      } catch (error) {
        if (getLayerFSErrorCode(error) === 'Capacity') {
          lastCapacityError = error
          continue
        }
        throw error
      }
    }
    if (!mountedWorkspace) {
      throw lastCapacityError ?? new Error('Unable to mount LayerFS workspace: all pooled sandboxes reached capacity.')
    }
  }

  let execId: string | undefined
  let cancelDispatched = false
  let abortListener: (() => void) | undefined

  const triggerCancel = () => {
    if (cancelDispatched || !mountedWorkspace || !execId) return
    cancelDispatched = true
    void client.workspace.cancel(mountedWorkspace, { exec: execId }).catch(() => {
      // Cancel error will surface through exec completion or unmount checks.
    })
  }

  if (request.signal) {
    abortListener = () => triggerCancel()
    request.signal.addEventListener('abort', abortListener, { once: true })
  }

  let execReceipt: WorkspaceExecReceipt
  let stdoutText = ''
  let stderrText = ''
  let stdoutTruncated = false
  let stderrTruncated = false
  let commitId: string | undefined
  let primaryError: unknown

  try {
    execReceipt = await client.workspace.exec(mountedWorkspace, request.command, {
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.env ? { env: request.env } : {}),
      on_progress: (progress) => {
        if (progress.phase === 'start' && typeof progress.exec === 'string' && !execId) {
          execId = progress.exec
          request.onExecStart?.(execId)
          if (request.signal?.aborted) {
            triggerCancel()
          }
        }
      },
    })

    // Collect spill files BEFORE workspace.unmount (unmount deletes spill files).
    if (execReceipt.stdout_file && mountedSandbox) {
      const spilled = await readSpillFileBounded(client, mountedSandbox, execReceipt.stdout_file, outputLimit)
      stdoutText = spilled.text
      stdoutTruncated = spilled.truncated
    } else {
      stdoutText = execReceipt.stdout ?? ''
      if (Buffer.byteLength(stdoutText, 'utf8') > outputLimit) {
        stdoutText = Buffer.from(stdoutText, 'utf8').subarray(0, outputLimit).toString('utf8')
        stdoutTruncated = true
      }
    }

    if (execReceipt.stderr_file && mountedSandbox) {
      const spilled = await readSpillFileBounded(client, mountedSandbox, execReceipt.stderr_file, outputLimit)
      stderrText = spilled.text
      stderrTruncated = spilled.truncated
    } else {
      stderrText = execReceipt.stderr ?? ''
      if (Buffer.byteLength(stderrText, 'utf8') > outputLimit) {
        stderrText = Buffer.from(stderrText, 'utf8').subarray(0, outputLimit).toString('utf8')
        stderrTruncated = true
      }
    }

    if (request.onOutput) {
      if (stdoutText) request.onOutput(stdoutText)
      if (stderrText) request.onOutput(stderrText)
    }

    // Always commit workspace edits even when exit_code !== 0.
    // Follow LayerFS 2.x official best practice: record the command and exit code in the commit message.
    const summary = request.command.replace(/\s+/g, ' ').trim().slice(0, 120)
    const commitReceipt = await client.workspace.commit(mountedWorkspace, {
      message: `exec (exit ${execReceipt.exit_code}): ${summary}`,
    })
    if (commitReceipt && typeof commitReceipt === 'object' && commitReceipt.outcome !== 'unchanged') {
      const validated = validateV2MutationReceipt(commitReceipt, { branch: target.branch })
      commitId = validated.commit
    } else if (typeof commitReceipt?.commit === 'string') {
      commitId = commitReceipt.commit
    }

    return {
      exitCode: execReceipt.exit_code,
      stdout: stdoutText,
      stderr: stderrText,
      stdoutTruncated,
      stderrTruncated,
      cancelled: Boolean(execReceipt.cancelled),
      execId: execReceipt.exec ?? execId,
      commit: commitId,
      sandbox: mountedSandbox,
      workspace: mountedWorkspace,
    }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (request.signal && abortListener) {
      request.signal.removeEventListener('abort', abortListener)
    }
    try {
      await client.workspace.unmount(mountedWorkspace)
    } catch (unmountError) {
      if (!primaryError) {
        throw new ToolOutcomeUnknownError(
          `LayerFS workspace unmount failed for ${mountedWorkspace}; inspect retained workspace before retrying: ${
            unmountError instanceof Error ? unmountError.message : String(unmountError)
          }`,
          { cause: unmountError },
        )
      }
    }
  }
}
