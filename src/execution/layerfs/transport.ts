import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { ToolNoEffectError, ToolOutcomeUnknownError } from '../../tools/tool.ts'
import {
  LayerFSNoEffectError,
  LayerFSOutcomeUnknownError,
  mapLayerFSError,
  type MapLayerFSErrorOptions,
  type SerializedLayerFSError,
} from './errors.ts'
import {
  NdjsonLineSplitter,
  parseWorkerLine,
  serializeWorkerLine,
  type WorkerMessage,
  type WorkerRequest,
} from './protocol.ts'
import { LAYERFS_WORKER_SCRIPT } from './worker-script.ts'

export interface TransportCallOptions extends MapLayerFSErrorOptions {
  /** Optional progress callback (used for `workspace.exec` `on_progress` exec IDs). */
  onProgress?: (data: unknown) => void
  /** Optional abort signal; sends `cancel_signal` to the worker when aborted. */
  signal?: AbortSignal
}

export interface LayerFSTransport {
  readonly connected: boolean
  readonly workerPid: number | null
  start(): Promise<void>
  call<T = unknown>(
    family: string,
    method: string,
    args: unknown[],
    options: TransportCallOptions,
  ): Promise<T>
  close(): Promise<void>
}

export interface BaseTransportConfig {
  /** Path to `@layerfs/node` ESM entry (local path or Linux path inside WSL2). */
  modulePath: string
  /** `LAYERFS_ROOT` path (layout 4). */
  root: string
  /** Optional `LAYERFS_NATIVE` path to `layerfs.node`. */
  nativeAddon?: string
  /** Optional `LAYERFS_LOGS_TAG`. */
  logsTag?: string
  /** Startup readiness timeout in ms (default: 15_000). */
  startupTimeoutMs?: number
  /** Close grace timeout in ms before SIGKILL (default: 5_000). */
  closeTimeoutMs?: number
}

export interface LocalNodeTransportConfig extends BaseTransportConfig {
  /** Executable used to spawn the worker (default: `process.execPath`). */
  nodeExecutable?: string
  /** Extra base environment (all inherited `LAYERFS_*` keys are stripped). */
  baseEnv?: NodeJS.ProcessEnv
}

export interface WslNodeTransportConfig extends BaseTransportConfig {
  /** WSL2 distribution name (e.g. `Ubuntu-24.04`). */
  distribution: string
  /** WSL2 user (`root` or `default`; omitted when `default`). */
  wslUser?: 'root' | 'default'
  /** Linux `node` executable inside WSL2 (default: `node`). */
  linuxNode?: string
  /** Windows `wsl.exe` executable (default: `wsl.exe`). */
  wslExecutable?: string
  /** Extra Windows host environment for spawning `wsl.exe`. */
  baseEnv?: NodeJS.ProcessEnv
}

interface PendingCall {
  id: number
  family: string
  method: string
  options: TransportCallOptions
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  cleanupAbort?: () => void
}

/**
 * Strips all inherited `LAYERFS_*` environment variables and sets only the
 * explicit LayerFS 2.x worker environment.
 */
export function buildCleanWorkerEnv(
  config: BaseTransportConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (key.startsWith('LAYERFS_')) continue
    env[key] = value
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  env.LAYERFS_WORKER_MODULE = config.modulePath
  env.LAYERFS_ROOT = config.root
  if (config.nativeAddon) env.LAYERFS_NATIVE = config.nativeAddon
  if (config.logsTag) env.LAYERFS_LOGS_TAG = config.logsTag
  return env
}

/**
 * Builds the `wsl.exe` argument list to launch the persistent Linux Node worker
 * inside WSL2 with a clean `LAYERFS_*` environment (using `env -u` / explicit
 * assignment via `sh -lc` so Windows `WSLENV` leakage cannot pollute the worker).
 */
export function buildWslSpawnSpec(config: WslNodeTransportConfig): {
  command: string
  args: string[]
} {
  const wslExe = config.wslExecutable ?? 'wsl.exe'
  const linuxNode = config.linuxNode ?? 'node'
  const args: string[] = ['-d', config.distribution]
  if (config.wslUser === 'root') {
    args.push('-u', 'root')
  }
  const envExports: string[] = [
    'for k in $(env | cut -d= -f1 | grep "^LAYERFS_"); do unset "$k"; done',
    `export LAYERFS_WORKER_MODULE=${shellQuotePosix(config.modulePath)}`,
    `export LAYERFS_ROOT=${shellQuotePosix(config.root)}`,
  ]
  if (config.nativeAddon) {
    envExports.push(`export LAYERFS_NATIVE=${shellQuotePosix(config.nativeAddon)}`)
  }
  if (config.logsTag) {
    envExports.push(`export LAYERFS_LOGS_TAG=${shellQuotePosix(config.logsTag)}`)
  }
  const scriptB64 = Buffer.from(LAYERFS_WORKER_SCRIPT, 'utf8').toString('base64')
  const shellCmd = [
    ...envExports,
    `exec ${shellQuotePosix(linuxNode)} --input-type=module -e "$(printf %s ${shellQuotePosix(scriptB64)} | base64 -d)"`,
  ].join('; ')
  args.push('--', 'sh', '-c', shellCmd)
  return { command: wslExe, args }
}

function shellQuotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Shared persistent child-process NDJSON-RPC transport.
 */
abstract class BaseWorkerTransport implements LayerFSTransport {
  private child: ChildProcessWithoutNullStreams | null = null
  private startPromise: Promise<void> | null = null
  private closing = false
  private nextId = 1
  private pid: number | null = null
  private pending = new Map<number, PendingCall>()
  private stderrChunks: string[] = []
  private stderrBytes = 0
  private readonly maxStderrBytes = 16_384

  constructor(protected readonly config: BaseTransportConfig) {}

  get connected(): boolean {
    return this.child !== null && !this.closing && this.child.exitCode === null && !this.child.killed
  }

  get workerPid(): number | null {
    return this.pid
  }

  protected abstract spawnWorker(): ChildProcessWithoutNullStreams

  async start(): Promise<void> {
    if (this.connected) return
    if (this.startPromise) return this.startPromise

    this.closing = false
    this.stderrChunks = []
    this.stderrBytes = 0
    this.pid = null

    const startupTimeoutMs = this.config.startupTimeoutMs ?? 15_000
    const child = this.spawnWorker()
    this.child = child

    const splitter = new NdjsonLineSplitter()

    const startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.terminateChild(child)
        reject(new LayerFSNoEffectError(
          `LayerFS worker failed to start within ${startupTimeoutMs}ms${this.formatStderrSuffix()}`,
          { layerfsCode: 'Unavailable' },
        ))
      }, startupTimeoutMs)

      const finishReady = (workerPid: number) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.pid = workerPid
        resolve()
      }

      const failStartup = (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.terminateChild(child)
        reject(error)
      }

      child.stderr.on('data', (chunk: Buffer) => {
        if (this.stderrBytes < this.maxStderrBytes) {
          const text = chunk.toString('utf8')
          const remaining = this.maxStderrBytes - this.stderrBytes
          this.stderrChunks.push(text.slice(0, remaining))
          this.stderrBytes += Math.min(text.length, remaining)
        }
      })

      child.stdout.on('data', (chunk: Buffer) => {
        for (const line of splitter.push(chunk)) {
          this.handleStdoutLine(line, finishReady, failStartup)
        }
      })

      child.on('error', (err) => {
        const mapped = new LayerFSNoEffectError(
          `Failed to spawn LayerFS worker: ${err.message}`,
          { layerfsCode: 'Unavailable' },
          { cause: err },
        )
        if (!settled) {
          failStartup(mapped)
        } else {
          this.handleUnexpectedDisconnect(`LayerFS worker process error: ${err.message}`)
        }
      })

      child.on('exit', (code, signal) => {
        for (const line of splitter.flush()) {
          this.handleStdoutLine(line, finishReady, failStartup)
        }
        if (this.child === child) {
          this.child = null
          this.pid = null
        }
        const reason = `LayerFS worker exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})${this.formatStderrSuffix()}`
        if (!settled) {
          failStartup(new LayerFSNoEffectError(reason, { layerfsCode: 'Unavailable' }))
        } else if (!this.closing) {
          this.handleUnexpectedDisconnect(reason)
        } else {
          this.rejectPendingOnClose()
        }
      })
    })

    this.startPromise = startPromise.finally(() => {
      if (this.startPromise === startPromise) {
        this.startPromise = null
      }
    })
    return this.startPromise
  }

  async call<T = unknown>(
    family: string,
    method: string,
    args: unknown[],
    options: TransportCallOptions,
  ): Promise<T> {
    if (options.signal?.aborted) {
      throw new LayerFSNoEffectError('LayerFS call aborted before dispatch', {
        layerfsCode: 'Unavailable',
      })
    }
    if (!this.connected) {
      await this.start()
    }
    const child = this.child
    if (!child || !this.connected) {
      throw new LayerFSNoEffectError('LayerFS worker transport is not connected', {
        layerfsCode: 'Unavailable',
      })
    }

    const id = this.nextId++
    const request: WorkerRequest = {
      id,
      type: 'call',
      family,
      method,
      args,
      ...(options.onProgress || options.signal ? { trackProgress: true } : {}),
    }

    return await new Promise<T>((resolve, reject) => {
      const pendingCall: PendingCall = {
        id,
        family,
        method,
        options,
        resolve: resolve as (value: unknown) => void,
        reject,
      }

      if (options.signal) {
        const onAbort = () => {
          if (!this.pending.has(id) || !this.connected || !this.child) return
          const cancelId = this.nextId++
          const cancelReq: WorkerRequest = { id: cancelId, type: 'cancel_signal', targetId: id }
          try {
            this.child.stdin.write(serializeWorkerLine(cancelReq))
          } catch {
            // Worker crash/exit handler will settle pending calls appropriately.
          }
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        pendingCall.cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, pendingCall)
      try {
        child.stdin.write(serializeWorkerLine(request))
      } catch (err) {
        this.pending.delete(id)
        pendingCall.cleanupAbort?.()
        reject(new LayerFSNoEffectError(
          `Failed to write LayerFS request ${family}.${method}: ${err instanceof Error ? err.message : String(err)}`,
          { layerfsCode: 'Unavailable' },
          { cause: err },
        ))
      }
    })
  }

  async close(): Promise<void> {
    const child = this.child
    if (!child) {
      this.closing = false
      return
    }
    this.closing = true
    const closeTimeoutMs = this.config.closeTimeoutMs ?? 5_000

    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (this.child === child) {
          this.child = null
          this.pid = null
        }
        this.rejectPendingOnClose()
        resolve()
      }

      const timer = setTimeout(() => {
        this.terminateChild(child)
        finish()
      }, closeTimeoutMs)

      child.once('exit', finish)

      try {
        const closeReq: WorkerRequest = { id: this.nextId++, type: 'close' }
        child.stdin.write(serializeWorkerLine(closeReq))
        child.stdin.end()
      } catch {
        this.terminateChild(child)
        finish()
      }
    })
  }

  private handleStdoutLine(
    line: string,
    onReady: (pid: number) => void,
    onStartupFail: (error: Error) => void,
  ): void {
    let message: WorkerMessage
    try {
      message = parseWorkerLine(line)
    } catch (error) {
      const err = new LayerFSOutcomeUnknownError(
        `Invalid LayerFS worker message: ${error instanceof Error ? error.message : String(error)}`,
        { layerfsCode: 'Unknown' },
      )
      onStartupFail(err)
      return
    }

    if (message.type === 'ready') {
      onReady(message.pid)
      return
    }

    if (message.type === 'fatal') {
      const mapped = mapLayerFSError(message.error, { mutating: false })
      onStartupFail(mapped)
      this.handleUnexpectedDisconnect(mapped.message, message.error)
      return
    }

    const pending = this.pending.get(message.id)
    if (!pending) return

    if (message.type === 'progress') {
      try {
        pending.options.onProgress?.(message.data)
      } catch {
        // Progress observer errors must not corrupt RPC framing.
      }
      return
    }

    this.pending.delete(message.id)
    pending.cleanupAbort?.()

    if (message.type === 'result') {
      pending.resolve(message.data)
      return
    }

    if (message.type === 'error') {
      pending.reject(mapLayerFSError(message.error, pending.options))
    }
  }

  private handleUnexpectedDisconnect(reason: string, serialized?: SerializedLayerFSError): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      entry.cleanupAbort?.()
      if (entry.options.mutating) {
        entry.reject(new LayerFSOutcomeUnknownError(
          `${reason} while ${entry.family}.${entry.method} was in flight; outcome unknown, do not blindly replay.`,
          {
            layerfsCode: serialized?.code ?? 'Unknown',
            attempted: true,
            ...(serialized?.fix ? { fix: serialized.fix } : {}),
          },
        ))
      } else {
        entry.reject(new LayerFSNoEffectError(
          `${reason} during read-only ${entry.family}.${entry.method}.`,
          {
            layerfsCode: serialized?.code ?? 'Unavailable',
            ...(serialized?.fix ? { fix: serialized.fix } : {}),
          },
        ))
      }
    }
  }

  private rejectPendingOnClose(): void {
    if (this.pending.size === 0) return
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      entry.cleanupAbort?.()
      if (entry.options.mutating) {
        entry.reject(new ToolOutcomeUnknownError(
          `LayerFS transport closed while ${entry.family}.${entry.method} was in flight; outcome unknown.`,
        ))
      } else {
        entry.reject(new ToolNoEffectError(
          `LayerFS transport closed while ${entry.family}.${entry.method} was in flight.`,
        ))
      }
    }
  }

  private terminateChild(child: ChildProcessWithoutNullStreams): void {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore if already exited.
    }
  }

  private formatStderrSuffix(): string {
    const stderr = this.stderrChunks.join('').trim()
    return stderr ? `: ${stderr}` : ''
  }
}

/**
 * Native macOS/Linux transport running the persistent worker via
 * `process.execPath` with `ELECTRON_RUN_AS_NODE=1`.
 */
export class LocalNodeTransport extends BaseWorkerTransport {
  constructor(private readonly localConfig: LocalNodeTransportConfig) {
    super(localConfig)
  }

  protected spawnWorker(): ChildProcessWithoutNullStreams {
    const executable = this.localConfig.nodeExecutable ?? process.execPath
    const env = buildCleanWorkerEnv(this.localConfig, this.localConfig.baseEnv)
    return spawn(executable, ['--input-type=module', '-e', LAYERFS_WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    })
  }
}

/**
 * Windows local & Remote Child transport running the persistent Linux Node
 * worker inside WSL2 over `wsl.exe` NDJSON-RPC.
 */
export class WslNodeTransport extends BaseWorkerTransport {
  constructor(private readonly wslConfig: WslNodeTransportConfig) {
    super(wslConfig)
  }

  protected spawnWorker(): ChildProcessWithoutNullStreams {
    const { command, args } = buildWslSpawnSpec(this.wslConfig)
    return spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.wslConfig.baseEnv ?? process.env,
      windowsHide: true,
    })
  }
}
