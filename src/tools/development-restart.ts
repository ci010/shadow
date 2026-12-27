import type { ExecutionContext } from './context.ts'
import type { Tool, ToolParameters } from './tool.ts'

// Private utility-process wire contract, validated again by the Electron host.
const RESTART_MESSAGE = { type: 'shadow:dev-restart' } as const
export const DEVELOPMENT_RESTART_DELAY_MS = 1500

interface RestartProcess {
  env: NodeJS.ProcessEnv
  parentPort?: {
    postMessage(message: typeof RESTART_MESSAGE | { type: 'shadow:dev-restart-backend' }): void
    on?(event: 'message', listener: (event: { data?: unknown }) => void): void
  }
}

export function developmentRestartAvailable(runtime: RestartProcess): boolean {
  return runtime.env.SHADOW_DEV_RESTART_TOOL === '1'
    && runtime.env.SHADOW_DESKTOP_DEV_IPC === '1'
    && runtime.env.NODE_ENV !== 'production'
    && typeof runtime.parentPort?.postMessage === 'function'
}

/** One instance per backend process, shared by all Project catalogs. */
export class DevelopmentRestartTool implements Tool {
  readonly name = 'development_restart'
  readonly description = 'Restart supervised Shadow (dev only). Prefer target="backend" for backend-only changes: build first, replace the backend and reload the window without restarting Electron. Omitted target or "app" restarts the whole app, including the desktop shell. Both can interrupt active sessions. Direct local admin only; not scripts or recovery.'
  readonly parameters: ToolParameters = {
    type: 'object', properties: { target: { type: 'string', enum: ['backend', 'app'] } }, additionalProperties: false,
  }
  private pending?: 'backend' | 'app'
  private listening = false

  // A failed staged build leaves this process serving. Allow a new request
  // only once Electron has finished the attempt, not on unrelated parent IPC.
  private listenForSettlement(): void {
    if (this.listening) return
    this.runtime.parentPort!.on!('message', ({ data }) => {
      if (this.pending === 'backend' && data && typeof data === 'object' && !Array.isArray(data)
        && Object.keys(data).length === 1 && 'type' in data && data.type === 'shadow:dev-restart-backend-settled') {
        this.pending = undefined
      }
    })
    this.listening = true
  }

  constructor(
    private readonly runtime: RestartProcess = process as RestartProcess,
    private readonly schedule: (callback: () => void, delay: number) => void = (callback, delay) => { setTimeout(callback, delay).unref() },
    private readonly onError: (error: unknown) => void = error => console.error('[development-restart] Request failed:', error),
  ) {}

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    if (!developmentRestartAvailable(this.runtime)) return 'Error: development restart is unavailable.'
    if (context.inputSource !== 'user' || !context.admin || context.remoteWorkdir || context.scriptInvocation || context.recoveringToolCall
      || !context.afterToolResultPublished || context.toolCallName !== 'invoke_tool') {
      return 'Error: development restart requires a direct local admin invoke_tool call with a publishable receipt.'
    }
    const target = Object.hasOwn(args, 'target') ? args.target : 'app'
    if (Object.keys(args).some(key => key !== 'target') || (target !== 'backend' && target !== 'app')) {
      return 'Error: development_restart accepts only target: "backend" or "app".'
    }
    const available = () => developmentRestartAvailable(this.runtime) && (target === 'app'
      || (this.runtime.env.SHADOW_DEV_BACKEND_RESTART_TOOL === '1' && typeof this.runtime.parentPort?.on === 'function'))
    if (!available()) return 'Error: backend-only development restart is unavailable. No restart requested.'
    context.signal.throwIfAborted()
    if (this.pending) return 'Development restart is already pending.'
    // Reserve only once the host has persisted and published the result. Failed
    // persistence/output must never trigger a restart or poison future retries.
    context.afterToolResultPublished(() => {
      if (this.pending || context.signal.aborted || !available()) return
      this.pending = target
      this.schedule(() => {
        if (!available()) { this.pending = undefined; return }
        try {
          if (target === 'backend') this.listenForSettlement()
          this.runtime.parentPort!.postMessage(target === 'backend' ? { type: 'shadow:dev-restart-backend' } : RESTART_MESSAGE)
        } catch (error) { this.pending = undefined; this.onError(error) }
      }, DEVELOPMENT_RESTART_DELAY_MS)
    })
    if (target === 'backend') return 'Backend restart requested. After receipt publication and a 1.5 second delay, Electron will build the backend. A failed build leaves it running. Replacement interrupts active sessions and reloads the window. This receipt does not confirm success.'
    return 'Development restart requested. This receipt is saved and published before a 1.5 second delay; Shadow will then restart and interrupt active sessions. Reconnect after startup.'
  }
}

export const developmentRestartTool = new DevelopmentRestartTool()

export function registerDevelopmentRestart(
  catalog: { registerBuiltin(name: string, tool: Tool): void },
  runtime: RestartProcess = process as RestartProcess,
  tool: DevelopmentRestartTool = developmentRestartTool,
): void {
  if (developmentRestartAvailable(runtime)) catalog.registerBuiltin(tool.name, tool)
}
