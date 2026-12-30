import { isWorkTool } from './work-names.ts'
import { ExecutionProgress, SESSION_ITERATION_LIMIT } from '../agent/context/execution-budget.ts'
import { executionTargetParameters, workspaceArguments } from './execution-target.ts'
import type { FolderRecord } from '../folders/contracts.ts'
import { trace } from '@opentelemetry/api'
import { OUTPUT_PREVIEW_CHARS } from '../utils/output-preview.ts'
import { spillOutputPreview } from '../utils/output-spill.ts'
import { ToolNoEffectError, ToolOutcomeUnknownError, isCompletedToolFailure, toolResultText, transientToolResult, transientToolSummary, type Tool as TypedTool, type ToolDefinition, type ToolExecutionHook, type ToolResult } from './tool.ts'
import { imageFromDataUrl, MAX_TOOL_IMAGES } from '../utils/image-input.ts'
import type { ExecutionContext } from './context.ts'
import type { NativeMedia, VideoSource } from '../providers/native-media.ts'
import type { McpConnection } from '../mcp/client.ts'
import { allowedSubagentModes, executionModeAllowsTool, type ExecutionMode } from '../sessions/execution-mode.ts'
import { CallTool } from './call.ts'
import type { AutomationPublishTool } from './automation-publish.ts'
import { isDelegationToolAllowed } from '../utils/tool-allow.ts'
import { MAX_CALL_TIMEOUT_MS } from '../sessions/execution-scope.ts'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js'
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js'
import { redactMcpText } from '../mcp/errors.ts'
import type { WorkToolGuard } from '../sessions/work-alignment.ts'
import { isVirtualPath } from '../vfs/virtual-fs.ts'
import { channelSupportsAsk, CHAT_QUESTION_GUIDANCE } from './ask-policy.ts'
type Tool = TypedTool<ToolResult>

export type ToolExecutionPolicy = (tool: Tool, args: Record<string, unknown>, context: ExecutionContext) => string | undefined

function isDelegate(name: string): name is 'delegate' | 'subagent' { return name === 'delegate' || name === 'subagent' }

const CHAT_DISPLAY_MAX_LENGTH = 200

/** These outputs keep their own pagination/receipt format up to the model-side ceiling. */
const EXEMPT_TOOLS = new Set(['workspace_use', 'read', 'glob', 'grep', 'delegate', 'subagent', 'import_tool', 'invoke_tool', 'sql'])

export function toolInvocationContract(tools: Tool[]): string {
  return 'Call active tools with invoke_tool({ name, args }). Tool contracts:\n' +
    tools.map(tool => JSON.stringify({
      name: tool.name, description: tool.description, parameters: tool.parameters,
    })).join('\n')
}

export interface FolderResolver {
  selectedFolder(id: string): FolderRecord | undefined
  executionTargetFolder(identifier: string, signal: AbortSignal): Promise<FolderRecord>
}

/**
 * Central registry of all available tools.
 */
export class Tools {
  private executionPolicy?: ToolExecutionPolicy
  setExecutionPolicy(policy: ToolExecutionPolicy): void { this.executionPolicy = policy }
  getExecutionPolicy(): ToolExecutionPolicy | undefined { return this.executionPolicy }
  private workGuard?: WorkToolGuard
  setWorkGuard(guard: WorkToolGuard): void { this.workGuard = guard }
  getWorkGuard(): WorkToolGuard | undefined { return this.workGuard }
  private folderResolver?: FolderResolver
  setFolderResolver(resolver: FolderResolver): void { this.folderResolver = resolver }
  protected tools = new Map<string, Tool>()
  protected workspace: string
  private truncationThreshold: number
  private hooks: ToolExecutionHook[] = []

  constructor(
    workspace: string,
    truncationThreshold = OUTPUT_PREVIEW_CHARS,
  ) {
    this.workspace = workspace
    this.truncationThreshold = truncationThreshold
  }

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      console.warn(`[tool-registry] Overwriting existing tool: ${tool.name}`)
    }
    this.tools.set(tool.name, tool)
    console.debug(`[tool-registry] Registered tool: ${tool.name}`)
  }

  /** Add a run-local direct tool without mutating the shared registry or its hooks. */
  withTool(tool: Tool): Tools {
    const copy = new Tools(this.workspace, this.truncationThreshold)
    copy.hooks = [...this.hooks]
    copy.tools = new Map(this.tools)
    copy.executionPolicy = this.executionPolicy
    copy.workGuard = this.workGuard
    copy.folderResolver = this.folderResolver
    copy.register(tool)
    return copy
  }

  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  /** Host context preparation is independent of the model's tool allowlist. */
  workingContextFolder(id: string) {
    if (this.folderResolver) return this.folderResolver.selectedFolder(id)
    const selector = this.tools.get('workspace_use') as unknown as Partial<FolderResolver> | undefined
    return typeof selector?.selectedFolder === 'function' ? selector.selectedFolder(id) : undefined
  }

  /** Per-call selection does not commit a new working context or import Folder instructions. */
  async executionTargetFolder(identifier: string, signal: AbortSignal) {
    if (this.folderResolver) return this.folderResolver.executionTargetFolder(identifier, signal)
    const selector = this.tools.get('workspace_use') as unknown as Partial<FolderResolver> | undefined
    if (typeof selector?.executionTargetFolder === 'function') {
      return selector.executionTargetFolder(identifier, signal)
    }
    throw new Error('Project Workspace targeting is unavailable; no fallback is allowed.')
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  /** Register a post-execution hook. Hooks run in registration order. */
  addHook(hook: ToolExecutionHook): void {
    this.hooks.push(hook)
    console.debug(`[tool-registry] Added hook: ${hook.name}`)
  }

  getChatTextDisplay(name: string, args: Record<string, unknown>): string {
    const tool = this.tools.get(name)
    if (!tool) {
      return ''
    }
    if (tool.getChatTextDisplay) {
      try {
        const text = tool.getChatTextDisplay(args)
        if (text.length > CHAT_DISPLAY_MAX_LENGTH) {
          return text.slice(0, CHAT_DISPLAY_MAX_LENGTH) + '...'
        }
        return text
      } catch (err) {
        console.warn(`Error in getChatTextDisplay for tool ${name}:`, err)
        return ''
      }
    }
    return ''
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<ToolResult> {
    const denial = context.tools?.executionDenial?.(name, args)
    if (denial) return denial
    const s = trace.getActiveSpan()
    s?.setAttributes({
      tool_name: name,
      args: JSON.stringify(args),
    })
    console.info(`Executing tool`)
    const tool = this.tools.get(name)
    if (!tool) {
      s?.setStatus({ code: 2, message: 'Tool not found' })
      return `Error: unknown tool "${name}"`
    }
    const executionDenied = (context.tools?.getExecutionPolicy() ?? this.getExecutionPolicy())?.(tool, args, context)
    if (executionDenied) return executionDenied
    if (context.layerfsWorkdir && tool.supportsLayerFSWorkdir !== true) {
      return `Error: tool "${name}" does not support LayerFS workdirs; no Main fallback is allowed`
    }
    if (context.remoteWorkdir && tool.supportsRemoteWorkdir !== true) {
      return `Error: tool "${name}" does not support remote workdirs`
    }
    let admission: ReturnType<WorkToolGuard['before']>
    try {
      context.signal?.throwIfAborted()

      await this.onBefore(name, args, context)
      context.signal?.throwIfAborted()
      admission = context.tools.getWorkGuard()?.before(tool, args, context)
      let result = await tool.execute(args, context)
      const receipt = admission
      admission = undefined
      let text = toolResultText(result)
      const failed = typeof result !== 'string' && result.isError !== undefined
        ? result.isError : /^(Error|Blocked):/.test(text)
      const receiptText = receipt?.finish(failed || context.signal.aborted,
        !context.signal.aborted && isCompletedToolFailure(result) ? 'returned' : undefined) ?? ''
      text += receiptText
      const images = typeof result === 'string' ? [] : result.content.filter(part => part.type === 'image_url')
      if (images.length > MAX_TOOL_IMAGES) throw new Error(`A tool result supports at most ${MAX_TOOL_IMAGES} images. Request fewer images.`)
      for (const image of images) imageFromDataUrl(image.image_url.url)
      const transient = transientToolSummary(result)
      if (transient !== undefined) {
        const summary = await this.onAfter(name, args, transient + receiptText, context)
        return transientToolResult([{ type: 'text', text }, ...images], summary)
      }
      // Run post-execution hooks
      text = await this.onAfter(name, args, text, context)

      if (
        !context.javascriptInvocation && text.length > this.truncationThreshold &&
        !EXEMPT_TOOLS.has(name) && !tool.preserveOutput &&
        !(name === 'search' && (
          (args.handler === 'grep' || args.handler === 'glob') && typeof args.path === 'string' && isVirtualPath(args.path) ||
          args.handler === 'glob' && args.path === undefined && typeof args.query === 'string' && isVirtualPath(args.query) ||
          typeof args.space === 'string' && (
            /^(?:glob|grep):[\\/]*v:/.test(args.space) ||
            /^(?:glob|grep)(?::.*)?$/.test(args.space) && typeof args.path === 'string' && isVirtualPath(args.path) ||
            /^(?:glob|glob:)$/.test(args.space) && args.path === undefined && typeof args.query === 'string' && isVirtualPath(args.query)
          )
        ))
      ) {
        text = await this.truncateAndSave(context.sessionId, name, text)
      }
      const isError = typeof result !== 'string' && result.isError
      return images.length || (context.javascriptInvocation && isError)
        ? { content: [{ type: 'text', text }, ...images], ...(isError ? { isError: true } : {}) }
        : text
    } catch (err) {
      admission?.finish(true, !context.signal?.aborted && err instanceof ToolNoEffectError ? 'none' : undefined)
      // Preserve cancellation and missing-effect evidence through nested callers.
      // The session boundary records typed uncertainty without replaying the call.
      if (context.signal?.aborted || err instanceof ToolOutcomeUnknownError) throw err
      // handle abort
      if (err instanceof Error && err.name === 'AbortError') {
        return `Tool execution aborted: ${name}`
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof Error) {
        s?.recordException(err)
      }
      s?.setStatus({ code: 2, message: msg })
      const text = `Error executing ${name}: ${msg}`
      return !context.javascriptInvocation && text.length > this.truncationThreshold
        ? this.truncateAndSave(context.sessionId, name, text) : text
    }
  }

  private async onBefore(
    toolName: string,
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<void> {
    for (const hook of this.hooks) {
      try {
        await hook.beforeExecute?.(toolName, args, context)
      } catch (err) {
        console.warn(
          `[tool-registry] Hook "${hook.name}" beforeExecute failed:`,
          err,
        )
      }
    }
  }

  /** Run all registered hooks and apply their output to the result. */
  private async onAfter(
    toolName: string,
    args: Record<string, unknown>,
    result: string,
    context: ExecutionContext,
  ): Promise<string> {
    for (const hook of this.hooks) {
      try {
        const out = await hook.afterExecute(toolName, args, result, context)
        if (out == null) continue
        if (typeof out === 'object' && 'replace' in out) {
          result = out.replace
        } else if (out) {
          result += out
        }
      } catch (err) {
        console.warn(`[tool-registry] Hook "${hook.name}" failed:`, err)
      }
    }
    return result
  }

  /**
   * Write the full result to a temp file and return a truncated version
   * with a pointer telling the AI to `read` for the rest.
   */
  private async truncateAndSave(
    sessionId: string,
    toolName: string,
    result: string,
  ): Promise<string> {
    return spillOutputPreview(this.workspace, sessionId, `tool-result-${toolName}`, result, this.truncationThreshold)
  }

  /** Return OpenAI function-calling compatible definitions. */
  getDefinitions(): ToolDefinition[] {
    return Array.from(this.tools.values()).map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
      optIn: t.optIn,
    }))
  }

  /** Check if a tool is readonly (safe to run in parallel). */
  isReadonly(name: string, args: Record<string, unknown> = {}): boolean {
    const readonly = this.get(name)?.readonly
    return typeof readonly === 'function' ? readonly(args) : readonly === true
  }

  /** All registered tool names. */
  names(): string[] {
    return Array.from(this.tools.keys())
  }
}

const progressGuard = Symbol('host progress guard')

/** A symbol survives the manager's object spread, never editable cron JSON.
 * These are emergency ceilings, not a normal target for a batch. */
export function progressLimits(allowedTools: readonly string[]) {
  return { allowedTools, [progressGuard]: true, inferenceRequests: 128, toolCalls: 384, argumentBytes: 1_048_576 } as const
}

/** Host-only policy: null explicitly disables aggregate budgets, not the allowlist. */
export type TrustedExecutionLimits = {
  allowedTools: readonly string[]
  [progressGuard]?: true
  onStall?: (reason: 'repeated' | 'failed') => void
} & (
  | { inferenceRequests: number; toolCalls: number; argumentBytes: number }
  | { inferenceRequests: null; toolCalls?: never; argumentBytes?: never }
)

// Two typical complete non-ASCII lessons (8000 UTF-16 units + JSON),
// then two concise receipt attempts. Oversize calls still hit the hard cap.
const publicationReserve = { calls: 4, bytes: 2 * 26000 + 2 * 8000 }

/**
 * Per-session tool overlay.
 *
 * Wraps a base {@link Tools} and adds a session-scoped dynamic layer
 * on top.  Dynamic tools are visible only within one session and are cleared
 * on sleep so they never leak across session boundaries.
 *
 * Lookup order: dynamic layer first, then base registry.
 */
export class SessionTools extends Tools {
  inferenceRequestLimit?: number | null
  onBudgetExhausted?: (kind: 'inference request' | 'tool') => void
  private trustedAllowlist?: readonly string[]
  private trustedBudgets?: { toolCalls: number; argumentBytes: number }
  private reservedReceipt?: string
  reserveReceipt(name: string): void {
    if (!this.trustedAllowlist?.includes(name)) throw new Error('Receipt is outside trusted limits')
    this.reservedReceipt = name
  }
  progress?: ExecutionProgress
  private get publicationReserve() {
    return this.reservedReceipt === 'organization_finish'
      ? { calls: 3, bytes: 48000 + 2 * 8000 } : publicationReserve
  }
  get hasPublicationReserve(): boolean {
    const limits = this.trustedBudgets
    const publication = this.reservedReceipt === 'organization_finish' ? 'organization_patch'
      : this.reservedReceipt === 'learning_result' ? 'learned_skill' : undefined
    return !!publication && !!this.trustedAllowlist?.includes(publication)
      && !!limits && limits.toolCalls > this.publicationReserve.calls && limits.argumentBytes > this.publicationReserve.bytes
  }
  private savingOnly = false
  /** Keep a write opportunity even when an exploration round issues many calls. */
  get needsSaveBoundary(): boolean {
    const limits = this.trustedBudgets
    const publicationReserve = this.publicationReserve
    return this.hasPublicationReserve && !!limits && (this.savingOnly || limits.toolCalls - this.trustedCalls <= publicationReserve.calls
      || limits.argumentBytes - this.trustedBytes <= publicationReserve.bytes)
  }
  restrictToSaving(): void {
    if (!this.hasPublicationReserve) throw new Error('Saving boundary requires trusted encapsulation')
    this.savingOnly = true
  }
  private isPublication(name: string, args: Record<string, unknown>): boolean {
    if (this.reservedReceipt === 'organization_finish') return name === 'organization_patch'
    return name === 'learned_skill' && (args.action === 'save' || args.action === 'patch')
      || name === 'learning_memory' && (args.action === 'save' || args.action === 'save_wiki')
  }
  private receiptOnly?: string
  /** Host loop may narrow a bounded task at its final inference boundary. */
  restrictToReceipt(name: string): void {
    if (!this.trustedAllowlist?.includes(name)) throw new Error('Receipt is outside trusted limits')
    this.receiptOnly = name
  }
  private trustedCalls = 0
  private trustedBytes = 0
  /** Apply host ceilings without widening or replacing the role's tool permissions. */
  setTrustedBudgets(limits: { inferenceRequests: number; toolCalls: number; argumentBytes: number }): void {
    this.trustedBudgets = { toolCalls: limits.toolCalls, argumentBytes: limits.argumentBytes }
    this.inferenceRequestLimit = limits.inferenceRequests
  }
  /** Additional fresh-run caps. Explicit null is unbounded; undefined uses the normal loop ceiling. */
  tightenAutomationBudget({ maxInferenceRequests, maxToolCalls, onExhausted }: {
    maxInferenceRequests?: number
    maxToolCalls?: number
    onExhausted?: (kind: 'inference request' | 'tool') => void
  }): void {
    this.onBudgetExhausted = onExhausted
    if (maxInferenceRequests !== undefined) {
      const current = this.inferenceRequestLimit === undefined ? SESSION_ITERATION_LIMIT : this.inferenceRequestLimit
      this.inferenceRequestLimit = Math.min(current ?? Infinity, maxInferenceRequests)
    }
    if (maxToolCalls !== undefined) {
      this.trustedBudgets = {
        toolCalls: Math.min(this.trustedBudgets?.toolCalls ?? Infinity, maxToolCalls),
        argumentBytes: this.trustedBudgets?.argumentBytes ?? Infinity,
      }
    }
  }
  setTrustedLimits(limits: TrustedExecutionLimits): void {
    this.trustedAllowlist = [...limits.allowedTools]
    this.progress = limits[progressGuard] ? new ExecutionProgress(limits.onStall) : undefined
    if (limits.inferenceRequests === null) {
      this.trustedBudgets = undefined
      this.inferenceRequestLimit = null
    } else {
      this.setTrustedBudgets(limits)
    }
  }
  override getExecutionPolicy(): ToolExecutionPolicy | undefined { return super.getExecutionPolicy() ?? this.base.getExecutionPolicy() }
  private askAvailable = true
  private askDenial = CHAT_QUESTION_GUIDANCE

  /** Host-bound automatic executors have no question delivery channel, in either phase. */
  restrictAutomaticWorkTools(): void {
    this.askAvailable = false
    this.askDenial = 'Automatic Work has no ask delivery channel. Read v:tools/work_note_create and invoke work_note_create with {workKey, body, notifyManager:true}. Check the notification receipt; comments do not authorize or unblock Work.'
  }

  restrictChannelTools(channel?: string, sessionId?: string): void {
    if (!channelSupportsAsk(channel, sessionId)) this.askAvailable = false
  }

  /** Host-only live output stamp; never populated by serialized configuration. */
  assertSnapshot?: () => void
  stampOutput?: (message: import('../bus/events.ts').OutboundMessage) => import('../bus/events.ts').OutboundMessage
  boundary?: import('../sessions/runtime-boundary.ts').RuntimeBoundary
  override getWorkGuard(): WorkToolGuard | undefined { return super.getWorkGuard() ?? this.base.getWorkGuard() }
  private borrowedOwner?: SessionTools
  private borrowedLifetime?: AbortSignal
  private dynamicLifetime = new AbortController()
  private readonly validators = new WeakMap<Tool, JsonSchemaValidator<unknown>>()
  private readonly dynamicResources = new Map<string, { active: boolean }>()
  private readonly foreground = new Set<Promise<unknown>>()
  private readonly foregroundScopes = new Map<AbortSignal, Set<Promise<unknown>>>()
  private scope?: { mode: ExecutionMode; modes: readonly ExecutionMode[]; blocked?: (reason: string) => void; deferred: boolean }
  private automationWorkRead = false
  private resetCallbacks: Array<() => void | Promise<void>> = []
  /** Session-scoped MCP connection cache, keyed by server name. */
  private mcpConns = new Map<
    string,
    { conn: McpConnection; activeArgs: string[]; resource: { active: boolean }; toolsSignature?: string; version: number }
  >()
  /** Tool whitelist — if set, only these tools are available. */
  private readonly allowed: Set<string> | undefined
  /** Tool blacklist — blocked unless overridden by allowed. */
  private readonly blocked: Set<string> | undefined

  constructor(
    private base: Tools,
    workspace: string,
    allowedTools?: string[],
    blockedTools?: string[],
    readonly allowedModules?: readonly string[],
  ) {
    super(workspace)
    this.allowed = allowedTools !== undefined ? new Set(allowedTools) : undefined
    this.blocked = blockedTools?.length ? new Set(blockedTools) : undefined
    this.allowedModules = allowedModules === undefined ? undefined : Object.freeze([...allowedModules])
  }

  enableAutomationWorkRead(): void {
    if (this.scope?.mode === 'task' && !this.scope.deferred && !this.trustedAllowlist) this.automationWorkRead = true
  }

  /** VFS read access is not permission to invoke any work_* operation. */
  canReadWork(): boolean {
    // Preserve the existing role boundary outside the host-granted cron run.
    if (!this.automationWorkRead) return this.canUseDynamic('work_update')
    if (this.scope?.mode !== 'task' || this.scope.deferred || this.trustedAllowlist) return false
    return this.allowed ? this.allowed.has('work') : !this.blocked?.has('work')
  }

  private automationPublisher?: AutomationPublishTool

  /** A terminal reply format, not a dynamic tool or a capability inherited by leaf snapshots. */
  enableAutomationPublish(tool: AutomationPublishTool): void {
    if (!this.scope || this.scope.mode === 'call' || this.scope.deferred || this.blocked?.has(tool.name)
      || (this.trustedAllowlist && !this.trustedAllowlist.includes(tool.name))) return
    this.base = this.base.withTool(tool)
    this.automationPublisher = tool
    this.allowed?.add(tool.name)
  }

  /** Check if a tool name passes the allow/block policy. */
  private isToolAllowed(name: string): boolean {
    if (name === 'automation_publish') return false
    if (name === 'report' && (this.scope?.mode === 'call' || !this.automationPublisher
      || this.base.get(name) !== this.automationPublisher)) return false
    if (this.scope?.deferred && name !== 'read' && name !== 'search') return false
    if (name === 'ask' && !this.askAvailable) return false
    if (!executionModeAllowsTool(this.scope?.mode, name)) return false
    if (isDelegate(name) || (name === 'call' && this.base.get(name) instanceof CallTool)) {
      if (this.scope && (name === 'call' ? !this.scope.modes.includes('call') : !this.scope.modes.length)) return false
      if (!this.allowed && this.base.get(name)?.optIn) return false
      return isDelegationToolAllowed({
        allowedTools: this.allowed && [...this.allowed], blockedTools: this.blocked && [...this.blocked],
      }, name)
    }
    if (name === 'invoke_tool' && this.allowed?.has('work')) return true
    if (this.allowed) return this.allowed.has(name)
    // Opt-in tools are hidden unless explicitly in allowedTools
    const tool = this.tools.get(name) ?? this.base.get(name)
    if (tool?.optIn) return false
    if (this.blocked) return !this.blocked.has(name)
    return true
  }

  /** Get a cached MCP connection for this session. */
  getMcpConn(
    name: string,
  ): { conn: McpConnection; activeArgs: string[]; version: number } | undefined {
    return this.mcpConns.get(name)
  }

  /** Cache an MCP connection for this session. */
  setMcpConn(name: string, conn: McpConnection, activeArgs: string[]): void {
    if (this.mcpConns.has(name)) throw new Error(`MCP connection "${name}" must be disconnected before replacement`)
    this.mcpConns.set(name, { conn, activeArgs, resource: { active: true }, version: 0 })
  }

  invalidateMcpTools(name: string): void {
    const cached = this.mcpConns.get(name)
    if (!cached) return
    cached.resource.active = false
    cached.resource = { active: true }
    cached.version++
  }

  refreshMcpTools(name: string, signature: string): void {
    const cached = this.mcpConns.get(name)
    if (!cached) throw new Error(`Missing MCP connection "${name}"`)
    if (cached.toolsSignature !== undefined && cached.toolsSignature !== signature) this.invalidateMcpTools(name)
    cached.toolsSignature = signature
  }

  /** Remove a cached MCP connection (e.g. on reconnect failure). */
  removeMcpConn(name: string): void {
    const cached = this.mcpConns.get(name)
    if (cached) cached.resource.active = false
    this.mcpConns.delete(name)
  }

  async disconnectMcpConn(name: string): Promise<void> {
    const cached = this.mcpConns.get(name)
    this.removeMcpConn(name)
    if (cached) await cached.conn.disconnect()
  }

  async invalidateMcpServers(names: ReadonlySet<string>): Promise<void> {
    const closing = [...this.mcpConns].filter(([, cached]) => names.has(cached.conn.config.name))
      .map(([key]) => this.disconnectMcpConn(key))
    const outcomes = await Promise.allSettled(closing)
    const failures = outcomes.filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'MCP connection cleanup failed')
  }

  get dynamicSignal(): AbortSignal { return this.dynamicLifetime.signal }

  /** Leaf snapshots borrow resources; independent sessions own their own resources. */
  get dynamicOwner(): SessionTools { return this.borrowedOwner ?? this }
  get ownerSignal(): AbortSignal { return this.borrowedLifetime ?? this.dynamicSignal }

  createIsolated(): SessionTools {
    const tools = new SessionTools(this.base, this.workspace,
      this.allowed ? [...this.allowed] : undefined, this.blocked ? [...this.blocked] : undefined, this.allowedModules)
    const policy = this.getExecutionPolicy()
    if (policy) tools.setExecutionPolicy(policy)
    tools.scope = this.scope
    tools.askAvailable = this.askAvailable
    tools.askDenial = this.askDenial
    return tools
  }

  /** Register a tool for the current session only. */
  registerDynamic(tool: Tool, connectionKey?: string, resource?: { active: boolean }): void {
    this.dynamicResources.delete(tool.name)
    if (connectionKey !== undefined) {
      const connection = this.mcpConns.get(connectionKey)
      if (!connection) throw new Error(`Missing MCP connection "${connectionKey}"`)
      this.dynamicResources.set(tool.name, connection.resource)
    } else if (resource) this.dynamicResources.set(tool.name, resource)
    this.register(tool) // writes into this.tools (the dynamic layer)
  }

  /** Execute an active session tool through the `invoke_tool` gateway. */
  async executeDynamic(
    name: string,
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<ToolResult> {
    const denial = this.executionDenial(name, args)
    if (denial) return denial
    if (!this.isDynamicToolAllowed(name)) {
      return `Error: dynamic tool "${name}" is not available for this agent type.`
    }
    if (!this.hasDynamic(name)) {
      return `Error: dynamic tool "${name}" is not active for this session.`
    }
    context.signal?.throwIfAborted()
    const tool = this.tools.get(name)!
    let validate = this.validators.get(tool)
    if (!validate) {
      try {
        validate = new AjvJsonSchemaValidator().getValidator(tool.parameters as JsonSchemaType)
        this.validators.set(tool, validate)
      } catch (error) {
        const reason = redactMcpText(error instanceof Error ? error.message : String(error), { phase: 'validate_config' })
        return `Error: invalid or unsupported input schema for "${name}"; no tool was executed. ${reason}. Ask the server owner to correct the schema.\n` +
          toolInvocationContract([tool])
      }
    }
    // Only our own directory schemas carry this exact property object. MCP
    // tools with a business field named folder must retain their own contract.
    if (tool.parameters.properties?.workspace === executionTargetParameters.workspace) {
      try { args = workspaceArguments(args) }
      catch (error) { return `Error: ${error instanceof Error ? error.message : String(error)}` }
    }
    const validation = validate(args)
    if (!validation.valid) {
      return `Error: invalid arguments for "${name}"; no tool was executed. ${validation.errorMessage}\n` +
        toolInvocationContract([tool])
    }
    return await super.execute(name, args, context)
  }

  /** Dynamic tools require the gateway in allowlist mode and honor blacklists by name. */
  canUseDynamic(name: string): boolean {
    return this.isDynamicToolAllowed(name)
  }

  private isDynamicToolAllowed(name: string): boolean {
    if (name === 'report' || name === 'automation_publish' || this.scope?.deferred) return false
    if (name === 'ask' && !this.askAvailable) return false
    if (!executionModeAllowsTool(this.scope?.mode, name)) return false
    if (isWorkTool(name)) return this.allowed
      ? this.allowed.has('work') || this.allowed.has(name)
      : !this.blocked?.has('work') && !this.blocked?.has(name)
    if (this.allowed) return this.allowed.has('invoke_tool')
    return !this.blocked?.has(name)
  }

  /** Whether a name belongs to the active session-only tool layer. */
  hasDynamic(name: string): boolean {
    if (this.dynamicResources.get(name)?.active === false) {
      this.tools.delete(name)
      this.dynamicResources.delete(name)
    }
    return this.tools.has(name)
  }

  activeDynamicTools(): Tool[] {
    return [...this.tools.values()].filter(tool => this.canUseDynamic(tool.name) && this.hasDynamic(tool.name))
  }

  setExecutionScope(mode: ExecutionMode, modes: readonly ExecutionMode[], blocked?: (reason: string) => void, deferred = false): void {
    const ceiling = allowedSubagentModes(mode, false)
    this.scope = { mode, modes: modes.filter(candidate => ceiling.includes(candidate)), blocked, deferred }
  }

  get executionMode(): ExecutionMode | undefined { return this.scope?.mode }

  runForeground<T>(parentSignal: AbortSignal, operation: (signal: AbortSignal, cancel: () => void) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const signal = AbortSignal.any([parentSignal, controller.signal])
    const children = new Set<Promise<unknown>>()
    const parent = this.foregroundScopes.get(parentSignal)
    this.foregroundScopes.set(signal, children)
    const cancel = () => controller.abort()
    const pending = Promise.resolve().then(() => operation(signal, cancel)).finally(async () => {
      cancel()
      while (children.size) await Promise.allSettled([...children])
      this.foregroundScopes.delete(signal)
    })
    this.foreground.add(pending)
    parent?.add(pending)
    const remove = () => { this.foreground.delete(pending); parent?.delete(pending) }
    void pending.then(remove, remove)
    return pending
  }

  async waitForForeground(): Promise<void> {
    while (this.foreground.size) await Promise.allSettled([...this.foreground])
  }

  executionDenial(name: string, args: Record<string, unknown>): string | undefined {
    if (this.scope?.deferred && (!this.isToolAllowed(name) || !this.base.isReadonly(name, args))) {
      return this.rejectExecution('Deferred calls allow only read-only read and search operations.')
    }
    if (this.receiptOnly && name !== this.receiptOnly) return this.rejectExecution(this.receiptOnly === 'organization_finish'
      ? 'Only organization_finish is allowed at this finish boundary.' : 'Only the learning receipt is allowed at this finish boundary.')
    if (this.savingOnly && name !== this.reservedReceipt && !this.isPublication(name, args)) {
      if (this.reservedReceipt === 'organization_finish') return this.rejectExecution('Only organization_patch or organization_finish at the saving boundary.')
      return this.rejectExecution('Only learned_skill save/patch, learning_memory save/save_wiki or learning_result at the saving boundary. Report unread scope as partial.')
    }
    if (this.trustedAllowlist && !this.trustedAllowlist.includes(name)) return this.rejectExecution("Tool is outside the trusted one-shot allowlist.")
    if (this.trustedAllowlist && name === 'import_tool' &&
      (typeof args.source !== 'string' || !args.source.startsWith('v:tools/') ||
        !this.trustedAllowlist.includes(args.source.slice('v:tools/'.length)) ||
        args.args !== undefined || args.server !== undefined)) {
      return this.rejectExecution('Trusted executions may import only explicitly granted catalog sources without extra arguments.')
    }
    if (name === 'ask' && !this.askAvailable) return this.rejectExecution(this.askDenial)
    if (name === 'invoke_tool' && typeof args.name === 'string') {
      return this.executionDenial(args.name, typeof args.args === 'object' && args.args !== null ? args.args as Record<string, unknown> : {})
    }
    if (this.scope?.mode === 'call' && name === 'exec' && args.timeout_ms !== undefined
      && (typeof args.timeout_ms !== 'number' || !Number.isInteger(args.timeout_ms)
        || args.timeout_ms < 1 || args.timeout_ms > MAX_CALL_TIMEOUT_MS)) {
      return this.rejectExecution(`Call exec requires timeout_ms between 1 and ${MAX_CALL_TIMEOUT_MS}; background execution is forbidden.`)
    }
    // The internal Work adapter also checks this gate for exact-key VFS reads.
    if (name === 'work' && args.action === 'context' && this.automationWorkRead && this.canReadWork()) return
    if (!executionModeAllowsTool(this.scope?.mode, name)) {
      return this.rejectExecution(`${name} is unavailable in ${this.scope?.mode} mode; return to the parent for durable coordination or deferred work.`)
    }
    if (this.scope?.mode === 'task' && name === 'session') {
      return this.rejectExecution('Task session metadata is parent-owned; read/write v:sessions/self.json for completion only.')
    }
    if (isDelegate(name) && this.scope && !this.scope.modes.includes('task') && args.mode === undefined) {
      return 'Error: asynchronous delegation is not allowed in this scope. Use call if available.'
    }
    if (name === 'call' && this.base.get(name) instanceof CallTool && this.scope && !this.scope.modes.includes('call')) {
      return this.rejectExecution('Blocking delegation is not allowed in this scope.')
    }

    if (isDelegate(name) && this.scope && typeof args.mode === 'string'
      && !this.scope.modes.includes(args.mode as ExecutionMode)) {
      return `Error: this session may create only: ${this.scope.modes.join(', ') || 'nothing'}.`
    }
  }

  rejectExecution(reason: string): string {
    if (this.scope?.mode === 'call') {
      this.scope.blocked?.(reason)
      return `Blocked: ${reason} Partial work and side effects are not rolled back.`
    }
    return `Error: ${reason}`
  }

  /** Blocking callers retain ownership of borrowed tool resources until the child returns. */
  snapshot(): SessionTools {
    const base = new Tools(this.workspace)
    const policy = this.getExecutionPolicy()
    if (policy) base.setExecutionPolicy(policy)
    const guard = this.getWorkGuard()
    if (guard) base.setWorkGuard(guard)
    for (const name of this.names()) {
      const tool = this.get(name)
      if (tool) base.register(tool)
    }
    const copy = new SessionTools(base, this.workspace,
      this.allowed ? [...this.allowed] : undefined, this.blocked ? [...this.blocked] : undefined, this.allowedModules)
    copy.scope = this.scope
    copy.borrowedOwner = this.dynamicOwner
    copy.askAvailable = this.askAvailable
    copy.askDenial = this.askDenial
    copy.borrowedLifetime = this.ownerSignal
    for (const tool of this.tools.values()) {
      if (this.canUseDynamic(tool.name) && this.hasDynamic(tool.name)) {
        copy.registerDynamic(tool)
        const resource = this.dynamicResources.get(tool.name)
        if (resource) copy.dynamicResources.set(tool.name, resource)
      }
    }
    return copy
  }

  /** Register a callback to run when the session resets (e.g. disconnect MCP). */
  onReset(cb: () => void | Promise<void>): void {
    this.resetCallbacks.push(cb)
  }

  /** Clear all session-scoped tools and run cleanup callbacks (called on sleep). */
  resetDynamic(): void {
    void this.resetDynamicAndWait().catch(error => console.error('[tools] Session resource cleanup failed', error))
  }

  async resetDynamicAndWait(): Promise<void> {
    this.dynamicLifetime.abort()
    this.dynamicLifetime = new AbortController()
    this.tools.clear()
    this.dynamicResources.clear()
    // Disconnect all session-owned MCP connections
    const closing: Promise<unknown>[] = []
    for (const { conn, resource } of this.mcpConns.values()) {
      resource.active = false
      closing.push(Promise.resolve().then(() => conn.disconnect()))
    }
    this.mcpConns.clear()
    const cbs = this.resetCallbacks.splice(0)
    for (const cb of cbs) {
      try { closing.push(Promise.resolve(cb())) }
      catch (error) { closing.push(Promise.reject(error)) }
    }
    const results = await Promise.allSettled(closing)
    const failures = results.filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Session resource cleanup failed')
  }

  override workingContextFolder(id: string) { return this.base.workingContextFolder(id) }

  // Folder resolution is a host service, not a session-local dynamic tool or
  // permission to expose workspace_use through the model's allowlist.
  override executionTargetFolder(identifier: string, signal: AbortSignal) {
    return this.base.executionTargetFolder(identifier, signal)
  }

  override get(name: string): Tool | undefined {
    if (!this.isToolAllowed(name)) return undefined
    return this.base.get(name)
  }

  override has(name: string): boolean {
    if (!this.isToolAllowed(name)) return false
    return this.base.has(name)
  }

  override getDefinitions(): ToolDefinition[] {
    this.assertSnapshot?.()
    this.boundary?.assertCurrent()
    const scope = this.scope
    return this.base.getDefinitions().filter((d) =>
      this.isToolAllowed(d.function.name)
      && (!isDelegate(d.function.name) || !scope || scope.modes.includes('task'))
    ).map(def => def.function.name === 'exec' && this.scope?.mode === 'call'
      ? { ...def, function: { ...def.function, description: `${def.function.description} In calls, execution stays foreground; timeout or cancellation terminates owned processes.`,
        parameters: { ...def.function.parameters, properties: { ...def.function.parameters.properties,
          timeout_ms: { type: 'integer', minimum: 1, maximum: MAX_CALL_TIMEOUT_MS, default: MAX_CALL_TIMEOUT_MS,
            description: 'Per-command foreground execution limit in milliseconds. Timeout terminates the process; the enclosing call has no overall deadline. Background execution is forbidden.' },
        } },
      } } : def)
  }

  override getChatTextDisplay(
    name: string,
    args: Record<string, unknown>,
  ): string {
    return this.base.getChatTextDisplay(name, args)
  }

  /** Resolve a previous read lazily: replaying observations needs no file IO.
   * executeNativeRead already charges this operation. Re-enter the ordinary read
   * policy, hooks and target resolver without charging a second tool call. */
  videoReader(source: VideoSource, context: ExecutionContext): NativeMedia {
    const reader: NativeMedia = { kind: 'video', videoId: source.id, device: source.device, read: async (request, signal) => {
      if (!this.has('read')) throw new Error('Read unavailable for this session.')
      const args = { path: source.path, ...(source.workspace ? { workspace: source.workspace } : {}) }
      let opened: NativeMedia | undefined
      const result = await this.base.execute('read', args, {
        ...context, signal: signal ?? context.signal, toolCallName: 'read', toolCallId: source.id,
        reopeningVideo: source, videoSources: undefined,
        attachNativeMedia: async (_, prepare) => { opened = await prepare(); return source.id },
      })
      if (transientToolSummary(result) === undefined || opened?.kind !== 'video') throw new Error('Video source unavailable for read.')
      if (source.revision && source.revision !== opened.revision) {
        reader.invalidated = true
        throw new Error('Video source changed. Read again for a new ID.')
      }
      return opened.read(request, signal)
    } }
    return reader
  }

  /** Apply the ordinary read restrictions and ceilings to each native call. */
  async executeNativeRead(operation: import('../agent/native-tools.ts').NativeOperation, context: ExecutionContext) {
    context.signal.throwIfAborted()
    this.assertSnapshot?.()
    this.boundary?.assertCurrent()
    const denial = this.admitExecution('read', operation.call.arguments)
    if (denial) throw new Error(denial)
    return operation.execute()
  }

  private admitExecution(name: string, args: Record<string, unknown>): string | undefined {
    if (this.reservedReceipt && this.trustedBudgets) {
      const denial = this.executionDenial(name, args)
      if (denial) return denial
      const bytes = Buffer.byteLength(JSON.stringify(args), 'utf8')
      const receipt = name === this.reservedReceipt
      const publicationReserve = this.publicationReserve
      // On the normal path, leave a second receipt for a rejected
      // success claim. Preserve tiny custom budgets' original single reserve.
      const full = this.hasPublicationReserve
      const reserve = receipt ? 0 : full ? 2 : 1
      const byteReserve = reserve * Math.min(8000, Math.floor(this.trustedBudgets.argumentBytes / 4))
      if (full && !receipt && !this.isPublication(name, args)
        && (this.trustedCalls + 1 > this.trustedBudgets.toolCalls - publicationReserve.calls
          || this.trustedBytes + bytes > this.trustedBudgets.argumentBytes - publicationReserve.bytes)) {
        if (this.reservedReceipt === 'organization_finish') return this.rejectExecution('Exploration limit: use organization_patch or organization_finish now.')
        return this.rejectExecution('Exploration limit: preserve save and receipt capacity. Use learned_skill save/patch or learning_memory save/save_wiki for supported work now; report partial with remaining items.')
      }
      if (this.trustedCalls + 1 > this.trustedBudgets.toolCalls - reserve
        || this.trustedBytes + bytes > this.trustedBudgets.argumentBytes - byteReserve) {
        if (this.reservedReceipt === 'organization_finish') return this.rejectExecution('Organization work budget exhausted; submit organization_finish using remaining receipt capacity.')
        return this.rejectExecution('Learning work budget exhausted; submit learning_result using remaining receipt capacity.')
      }
    }
    if (this.trustedBudgets) {
      this.trustedCalls++
      this.trustedBytes += Buffer.byteLength(JSON.stringify(args), "utf8")
      if (this.trustedCalls > this.trustedBudgets.toolCalls || this.trustedBytes > this.trustedBudgets.argumentBytes) {
        this.onBudgetExhausted?.('tool')
        throw new Error('One-shot tool budget exhausted')
      }
    }
    const denial = this.executionDenial(name, args)
    if (denial) return denial
    if (!this.isToolAllowed(name)) {
      return this.rejectExecution(`tool "${name}" is not available for this agent type.`)
    }
  }

  override async execute(name: string, args: Record<string, unknown>, context: ExecutionContext): Promise<ToolResult> {
    return this.admitExecution(name, args) ?? this.base.execute(name, args, context)
  }

  override names(): string[] {
    return this.base.names().filter((n) => this.isToolAllowed(n))
  }
}
