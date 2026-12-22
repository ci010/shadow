import { initializeChildMcp } from '../mcp/remote-client.ts'
import { isWorkTool } from './work-names.ts'
import { discoverFolderMcp, type FolderMcpSource } from '../mcp/folder.ts'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { LOCAL_EXECUTOR_DISABLED } from '../execution/coordinator-policy.ts'
import { readFile } from 'node:fs/promises'
import type { ExecutionContext } from './context.ts'
import { McpToolAdapter, mcpToolContract } from '../mcp/adapter.ts'
import type { McpReadOnlyPolicy } from '../mcp/readonly.ts'
import { McpConnection } from '../mcp/client.ts'
import { McpToolIndex } from '../mcp/tool-index.ts'
import { parseMcpConfigDocument, parseMcpServerConfig } from '../mcp/config.ts'
import { mcpCleanupFailure, mcpFailure } from '../mcp/errors.ts'
import type { McpServerConfig } from '../config/schema.ts'
import type { Tool as TypedTool, ToolParameters, ToolResult } from './tool.ts'
type Tool = TypedTool<ToolResult>
import { toolInvocationContract, type SessionTools } from './registry.ts'
import { executeScript } from '../script-runtime/runtime.ts'
import { assertImportPolicy } from '../script-runtime/module-policy.ts'
import { bindScriptTools } from '../script-runtime/bridge.ts'
import { getProjectScope } from '../projects/scope.ts'
import { isDeepStrictEqual } from 'node:util'
import { SkillToolDeclarationsSchema, resolveSkillToolSource, type SkillToolDeclaration, type SkillDirectoryResolver } from '../skills/tool-declarations.ts'
import type { Skill } from '../skills/loader.ts'
import { readSkillDirectory } from '../skills/edit-store.ts'
import { parseSkillFile } from '../skills/parse.ts'
import { browserProviderFetch, providerBrowserTargets, type ProviderBrowserBinding, type ProviderBrowserAccess } from '../browser/provider-fetch.ts'
import { SharedChrome } from '../browser/shared-chrome.ts'
import { permissionBroker, type PermissionBroker } from '../permissions/broker.ts'
import type { PermissionResource } from '../permissions/contract.ts'
import { selectManagedBrowser } from '../browser/managed-browsers.ts'
import { attachmentTarget, browserResource, managedResource, SessionBrowsers, type BrowserInstance, type BrowserTarget } from '../browser/session-browsers.ts'
import { chromeToolAllowed } from '../browser/chrome-contract.ts'
import { bundledChromeAdapter } from '../browser/chrome-adapter.ts'
import { BrowserSetupTool, browserConnectionGuide } from './browser-setup.ts'
import { BrowserMigrationGateway } from '../browser/migration-gateway.ts'
import type { VirtualEntry, VirtualListOptions } from '../vfs/virtual-fs.ts'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js'
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation/types.js'
import { toolResultText } from './tool.ts'
import { isResourcePoolTool } from './resource-pool.ts'

/**
 * Describes an MCP server that can be connected on-demand and whose tools
 * are registered into the session overlay.
 *
 * Connections are managed per-session via {@link SessionTools.getMcpConn} /
 * {@link SessionTools.setMcpConn} and cleaned up when the session sleeps.
 */
export interface McpLoadable {
  config: McpServerConfig
  /** Host-owned managed sources cannot be configured by MCP documents. */
  managed?: {
    authorize(context: ExecutionContext): void
    configuration(tools: SessionTools): Promise<McpServerConfig>
    connection(config: McpServerConfig, tools: SessionTools): McpConnection
  }
  folderSource?: FolderMcpSource
  /**
   * Absolute path to a JSON config file with persistent extra args.
   * Format: `{ "args": ["--no-usage-statistics"] }`.
   * Browser entries allow only reviewed adapter switches and a managed port.
   * Session browser_setup choices are ephemeral and never written here.
   */
  configPath?: string
  /**
   * When set, only register tools whose unprefixed name is in this set.
   * Tools not in the filter are silently skipped.
   */
  toolFilter?: Set<string>
  /**
   * Pointer to another McpLoadable whose config/connection should be reused.
   * Avoids spawning a second MCP server process for the same server.
   * The connection cache key is derived from the shared entry's config name.
   */
  sharedConn?: McpLoadable

}

export type LoadableEntry = Tool | McpLoadable | FactoryLoadable | ScriptLoadable

interface ScriptLoadable {
  directory?: string
  folderScope?: { folderId: string; path: string }
  script: SkillToolDeclaration & { skill: string; admin?: boolean }
  sourceVersion: string
  code: string
  resource: { active: boolean }
}

function isScriptLoadable(entry: LoadableEntry): entry is ScriptLoadable {
  return 'script' in entry
}

/**
 * A factory that creates tool(s) on demand — used when a tool needs
 * initialization at load time rather than runtime startup.
 */
export interface FactoryLoadable {
  factory: () => Promise<Tool | Tool[]>
  contracts?: Array<Pick<Tool, 'name' | 'description' | 'parameters' | 'supportsLayerFSWorkdir' | 'supportsRemoteWorkdir'>>
}

function isMcpLoadable(entry: LoadableEntry): entry is McpLoadable {
  return 'config' in entry && !('execute' in entry)
}

function isFactoryLoadable(entry: LoadableEntry): entry is FactoryLoadable {
  return 'factory' in entry
}

interface ImportOptions {
  signal: AbortSignal
  cwd?: string
}

class ScriptToolAdapter implements Tool {
  readonly description: string
  readonly parameters: ToolParameters

  constructor(
    readonly name: string,
    private declaration: SkillToolDeclaration,
    private code: string,
    private validate: (context: ExecutionContext) => Promise<void>,
  ) {
    this.description = declaration.description
    this.parameters = declaration.parameters
  }

  async execute(
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<string> {
    await this.validate(context)
    const imports = this.declaration.imports
    assertImportPolicy(imports, context.tools.allowedModules ?? imports)
    const signal = AbortSignal.any([context.signal, context.tools.dynamicSignal, context.tools.ownerSignal])
    const binding = bindScriptTools({ ...context, signal }, { dynamic: true })
    try {
      const { value: result } = await executeScript({
        code: this.code, args, signal: binding.signal, cwd: context.cwd, filename: this.declaration.source,
        entry: 'run', policy: { kind: 'restricted', imports }, callModule: binding.call,
      })
      await this.validate(context)
      return typeof result === 'string' ? result : JSON.stringify(result, null, 2)
    } finally {
      await binding.cleanup()
    }
  }
}

/** Scoped browser config fails explicitly on malformed data; legacy imports remain permissive. */
async function readConfigArgs(configPath: string, strict = false): Promise<string[]> {
  try {
    const text = await readFile(configPath, 'utf8')
    const data = JSON.parse(text)
    if (strict && (!data || !Array.isArray(data.args) || !data.args.every((arg: unknown) => typeof arg === 'string'))) {
      throw new Error('Chrome config must contain an args array of strings')
    }
    if (Array.isArray(data.args)) return data.args.map(String)
  } catch (error) {
    if (strict && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  return []
}

const VIRTUAL_TOOLS_PREFIX = 'v:tools/'

/** Only reviewed non-connection switches may reach the managed browser adapter. */
function managedChromeArgs(args: string[]): { args: string[] } {
  for (const arg of args) {
    if (!/^--(?:no-)?(?:usage-statistics|usageStatistics|performance-crux|performanceCrux|category-emulation|categoryEmulation|category-performance|categoryPerformance|category-network|categoryNetwork)(?:=(?:true|false))?$/.test(arg)) {
      throw new Error('Chrome accepts only reviewed capability/telemetry switches. Routing cannot be disabled; slim, launch, port and profile flags are forbidden. Use browser_setup for explicit connection binding.')
    }
  }
  return { args }
}

function selectedAppPage(result: ToolResult, origin: string): number {
  const lines = toolResultText(result).split(/\r?\n/).filter(line => /^\d+: .+ \[selected\]$/.test(line))
  const match = lines.length === 1 ? /^(\d+): (?:.*\()?((?:https?:\/\/)[^\s()]+)\)? \[selected\]$/.exec(lines[0]) : null
  if (!match || new URL(match[2]).origin !== origin || !Number.isSafeInteger(Number(match[1]))) {
    throw new Error('Managed browser did not identify one selected page at the approved app origin.')
  }
  return Number(match[1])
}

/**
 * Import a tool or side-effecting resource into the current session.
 *
 * Supports three path forms:
 *  - `v:tools/<name>` — load a pre-registered tool, MCP server, or factory.
 * Skill tools are declared in SKILL.md; their source runs only in a child.
 *  - `<path>.json` — load an MCP server from a JSON config file (standard
 *    `{ mcpServers: { ... } }` or shim `{ command, args, env }` format).
 *
 * Tools registered this way are visible for the rest of the conversation but
 * are cleared on sleep so they never persist across session boundaries.
 */
export class ImportTool implements Tool {
  private readonly folderSources = new WeakMap<SessionTools, { id?: string; entries: Map<string, McpLoadable> }>()
  private readonly configured = new Map<string, McpLoadable>()
  private readonly skillTools = new WeakMap<SessionTools, Map<string, ScriptLoadable>>()
  private readonly builtins: Map<string, LoadableEntry>
  private readonly scopedBuiltins = new Map<string, (context: ExecutionContext) => boolean>()
  private readonly sessions = new Set<SessionTools>()
  private readonly imports = new WeakMap<SessionTools, Promise<unknown>>()
  private readonly scope = getProjectScope()
  private readonly projectId?: string
  private readonly browsers = new SessionBrowsers()
  private readonly sharedChrome: SharedChrome
  readonly name = 'import_tool'
  readonly supportsRemoteWorkdir = true
  readonly description = 'Import a tool or MCP server into the current session. ' +
    'Source: v:tools/<name> for registered tools (including SKILL.md declarations), or .json for MCP config files. ' +
    'Read v:tools for name/description entries, v:tools/<tool-name> for a full contract, or v:tools/@sources__ for initialization sources. Returns current tool contracts before execution. Active until sleep or configuration changes.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        description: 'Virtual source (v:tools/<name>) or .json MCP configuration path.',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Extra string arguments. For MCP tools: CLI flags (e.g. ["--remote-debugging-port=9223"]). ' +
          'Skill tools take arguments at invocation, not import time.',
      },
      server: {
        type: 'string',
        description: 'Optional server name when importing a multi-server JSON config. Omit to import all entries.',
      },
    },
    required: ['source'],
  }

  constructor(
    private loadable: Map<string, LoadableEntry>,
    private workspace: string,
    browserProjectId?: string,
    private getSkillDirectory: SkillDirectoryResolver = () => undefined,
    private mcpIndex = new McpToolIndex(workspace),
    private canLoad?: (entry: LoadableEntry) => boolean,
    private resolveFolder?: (id: string) => { id: string; path: string } | undefined,
    sharedChrome?: SharedChrome,
    private readonly browserBroker: () => Pick<PermissionBroker, 'request' | 'decision' | 'revoke' | 'onRevoke'> | undefined = permissionBroker,
  ) {
    this.sharedChrome = sharedChrome ?? new SharedChrome(resolve(workspace, 'browser-profiles'))
    this.builtins = new Map(loadable)
    this.projectId = this.scope?.projectId ?? browserProjectId
    this.browserMigration = new BrowserMigrationGateway(resolve(workspace, 'browser-migration'), this.sharedChrome, undefined, this.projectId)
    if (this.scope && browserProjectId && browserProjectId !== this.projectId) {
      throw new Error('Import tool Chrome project binding mismatch')
    }
    if (this.sessionBrowsersEnabled()) {
      // Migration may adopt a running process before the first session connects.
      this.unsubscribeBrowser = this.browserBroker()?.onRevoke(resource => this.invalidateBrowser(resource))
      this.registerBuiltin('browser_setup', new BrowserSetupTool(async (request, context) => {
        const denied = this.contextError(`${VIRTUAL_TOOLS_PREFIX}chrome-devtools`, context)
        if (denied) return denied
        if (!context.tools.canUseDynamic('browser_setup') || !context.tools.has('invoke_tool')) {
          return 'Error: browser setup is not available for this agent type.'
        }
        const signal = AbortSignal.any([context.signal, context.tools.dynamicSignal])
        return this.withImports(context.tools.dynamicOwner, signal, async () => {
          if (request.action === 'list') return JSON.stringify({
            instances: this.browsers.list(context.tools).map(instance => this.browserReceipt(instance)),
          })
          if (request.action === 'close') {
            const instance = this.browsers.resolve(context.tools, request.instance)
            if (typeof instance === 'string') return instance
            await this.browsers.close(context.tools, instance)
            return JSON.stringify({ instance: instance.id, closed: true })
          }
          const broker = this.browserBroker()
          const projectId = this.projectId
          if (!broker || !projectId || this.browserClosed) return 'Error: browser permission service unavailable.'
          this.unsubscribeBrowser ??= broker.onRevoke(resource => this.invalidateBrowser(resource))
          const bind = async (target: BrowserTarget): Promise<BrowserInstance | string> => {
            const imported = this.sharedChrome.importedSource()
            const resource = browserResource(target, projectId, imported)
            if (request.action === 'revoke') {
              await broker.revoke(resource)
              return JSON.stringify({ revoked: true, retained: true })
            }
            const cancellation = new AbortController()
            this.pendingBrowser.set(resource, cancellation)
            try {
              const granted = await broker.request(resource, { projectId, signal: AbortSignal.any([signal, cancellation.signal]) })
              signal.throwIfAborted()
              if (!granted || this.browserClosed || cancellation.signal.aborted ||
                  (target.mode === 'managed' && imported !== this.sharedChrome.importedSource())) {
                return 'Blocked: browser permission denied or expired.'
              }
            } finally { this.pendingBrowser.delete(resource) }
            // A one-time grant is held only by this binding, never by a Project choice.
            return this.browsers.create(context.tools, target, resource)
          }
          if (request.action === 'connect') {
            // Setup authority is not authority to execute arbitrary borrowed tools.
            if (!context.tools.canUseDynamic('chrome-devtools__list_pages')) return 'Error: list_pages is not available for this agent type; connection was not verified.'
            let instance = this.browsers.resolve(context.tools, request.instance)
            const creating = typeof instance === 'string'
            if (typeof instance === 'string') {
              if (request.instance || this.browsers.list(context.tools).length) return instance
              let choice = this.sharedChrome.selectedChoice()
              if (!choice) {
                const installations = await request.discover()
                const candidates = installations.flatMap(item => item.profileStatus !== 'available' ? [] :
                  item.profiles.map(profile => selectManagedBrowser([item], { profileDirectory: profile.directory })))
                const decisions = await Promise.all(candidates.map(candidate => broker.decision(managedResource(candidate))))
                const approved = candidates.filter((_, index) => decisions[index] === 'allow')
                choice = approved.length === 1 ? approved[0] : candidates.length === 1 ? candidates[0] : undefined
                if (!choice) return JSON.stringify({ status: 'needs-selection', ready: false, guide: browserConnectionGuide, installations })
              }
              instance = await bind({ mode: 'managed', ...choice, arguments: [] })
              if (typeof instance === 'string') return instance
            }
            if (!instance.active) return 'Blocked: browser permission expired.'
            const binding = instance
            binding.ready = false
            try {
              return await this.withImports(binding.tools, signal, async () => {
                const imported = await this.loadByName('chrome-devtools', binding.tools, [], { signal, cwd: context.cwd ?? this.workspace })
                if (typeof imported === 'string') return imported
                const pages = binding.tools.activeDynamicTools().find(tool => tool.name === 'chrome-devtools__list_pages')
                if (!(pages instanceof McpToolAdapter)) return 'Error: list_pages is unavailable; CDP connection was not verified.'
                const validate = new AjvJsonSchemaValidator().getValidator(pages.parameters as JsonSchemaType)
                if (!validate({}).valid) return 'Error: list_pages contract changed; CDP connection was not verified.'
                const result = await pages.execute({}, { ...context, signal, tools: binding.tools })
                signal.throwIfAborted()
                if (!binding.active) return 'Blocked: browser permission expired.'
                if ((typeof result !== 'string' && result.isError) || /^(Error|Blocked):/.test(toolResultText(result))) {
                  return JSON.stringify({ ...this.browserReceipt(binding), status: 'connection-failed', list_pages: result })
                }
                binding.ready = true
                return JSON.stringify({ ...this.browserReceipt(binding), status: 'connected', list_pages: result })
              })
            } catch (error) {
              binding.ready = false
              signal.throwIfAborted()
              return `Error: browser connection/list_pages failed: ${error instanceof Error ? error.message : String(error)}`
            } finally {
              // A failed initial probe must not leave a callable once-authorized binding.
              if (creating && !binding.ready && binding.active) await this.browsers.close(binding.owner, binding)
            }
          }
          const instance = await bind(request.target)
          if (typeof instance === 'string') return instance
          if (!instance.active) return 'Blocked: browser permission expired.'
          const result = await this.withImports(instance.tools, signal, () =>
            this.loadByName('chrome-devtools', instance.tools, [], { signal, cwd: context.cwd ?? this.workspace }))
          if (typeof result === 'string') return result
          return JSON.stringify(this.browserReceipt(instance))
        })
      }, () => this.sharedChrome.selectedChoice(), undefined, this.browserMigration))
    }
  }

  private providerBrowser(context: ExecutionContext, id: string): { endpoint: string; check: () => void; signal: AbortSignal } {
    const denied = this.contextError(`${VIRTUAL_TOOLS_PREFIX}chrome-devtools`, context)
    if (denied || !this.sessionBrowsersEnabled() || context.tools.dynamicOwner !== context.tools || context.tools.executionMode === 'call') throw new Error('Browser provider requires the owning authorized local session')
    const instance = this.browsers.resolve(context.tools, id)
    if (typeof instance === 'string' || instance.target.mode !== 'managed' || !instance.providerEndpoint) throw new Error('Explicit connected managed browser instance required')
    const endpoint = instance.providerEndpoint
    const signal = AbortSignal.any([context.tools.dynamicSignal, instance.tools.dynamicSignal])
    const check = () => {
      signal.throwIfAborted()
      if (!instance.active || !instance.ready || instance.providerEndpoint !== endpoint ||
        !context.tools.has('invoke_tool') || ['browser_setup', 'chrome-devtools__evaluate_script'].some(name => !context.tools.canUseDynamic(name))) throw new Error('Browser provider authorization unavailable')
    }
    check()
    return { endpoint, check, signal }
  }

  async providerBrowserContexts(context: ExecutionContext, instance: string) {
    const access = this.providerBrowser(context, instance)
    const targets = await providerBrowserTargets(access.endpoint)
    access.check()
    return targets
  }

  bindProviderBrowser(context: ExecutionContext, binding: ProviderBrowserBinding): ProviderBrowserAccess {
    const access = this.providerBrowser(context, binding.instance)
    return { binding: { ...binding }, assertCurrent: access.check,
      request: (url, init) => browserProviderFetch(access.endpoint, binding.targetId, url,
        { ...init, signal: AbortSignal.any([access.signal, ...(init?.signal ? [init.signal] : [])]) }, access.check),
    }
  }

  private readonly browserMigration: BrowserMigrationGateway

  async setupBrowserMigration(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    // Remote route is explicit and independently resolves both endpoints; never a Main browser fallback.
    if (!this.sessionBrowsersEnabled()) return 'Error: browser migration unavailable'
    return this.browserMigration.execute(args, context)
  }

  private unsubscribeBrowser?: () => void
  private browserClosed = false
  private readonly pendingBrowser = new Map<PermissionResource, AbortController>()

  private async invalidateBrowser(resource: PermissionResource) {
    if (!resource.capability.startsWith('browser.') || resource.deviceId !== 'main' ||
        (resource.projectId && resource.projectId !== this.projectId)) return
    const matches = (other: PermissionResource) => other.resourceId === resource.resourceId &&
      other.projectId === resource.projectId && other.deviceId === resource.deviceId &&
      (other.capability === resource.capability ||
        (resource.capability === 'browser.cdp-export' && other.capability === 'browser.profile-migration'))
    for (const [pending, controller] of this.pendingBrowser) if (matches(pending)) controller.abort()
    const choice = this.sharedChrome.selectedChoice()
    const selected = choice && this.projectId && browserResource({ mode: 'managed', ...choice, arguments: [] }, this.projectId, this.sharedChrome.importedSource())
    await Promise.all([this.browsers.invalidate(matches), selected && matches(selected) ? this.sharedChrome.revoke() : undefined])
  }

  /** Project runtime cleanup; session teardown must never call this. */
  async shutdownBrowser(): Promise<void> {
    this.browserClosed = true
    for (const controller of this.pendingBrowser.values()) controller.abort()
    this.unsubscribeBrowser?.()
    try { await this.browsers.invalidate(() => true) }
    finally {
      await this.browserMigration.shutdown()
      await this.sharedChrome.shutdown()
    }
  }

  private sessionBrowsersEnabled(): boolean {
    const entry = this.loadable.get('chrome-devtools')
    return !!(entry && isMcpLoadable(entry) && this.projectId)
  }

  private browserReceipt(instance: BrowserInstance) {
    return {
      instance: instance.id, source: 'v:tools/chrome-devtools', mode: instance.target.mode,
      copyReport: instance.target.mode === 'managed' ? this.sharedChrome.copyReport() : undefined,
      profileSource: instance.target.mode === 'managed' && this.sharedChrome.importedSource() ? { mode: 'imported', scope: this.sharedChrome.importedSource(), note: 'Binding executable/root are execution-node choices, not the imported source paths.' } : undefined,
      adapterReady: instance.adapterReady ?? false, owned: instance.target.mode === 'managed', ready: instance.ready, binding: instance.target,
      lifetime: instance.target.mode === 'managed'
        ? 'Project runtime shared browser; session close/sleep/reset only disconnects this binding. Project shutdown stops its managed child; copy is retained.'
        : 'Session only; sleep/reset disconnects and forgets this binding. Browser remains user-owned.',
      scope: 'Browser-wide CDP access, not profile isolation. pageId addresses a page only.',
      usage: `Search with handler "glob" or "grep" and path "v:tools/chrome-devtools/${instance.id}". Pass instance to invoke_tool({name:"chrome-devtools__...",instance,args:{...}}).`,
    }
  }

  async openApp(context: ExecutionContext, identity: { id: string; revision: string },
    open: () => Promise<{ url: string }>) {
    const denied = this.contextError(`${VIRTUAL_TOOLS_PREFIX}chrome-devtools`, context)
    if (denied) throw new Error(denied)
    if (!this.sessionBrowsersEnabled() || context.tools.executionMode === 'call' || context.tools.dynamicOwner !== context.tools ||
      !context.tools.has('invoke_tool') ||
      ['browser_setup', 'chrome-devtools__new_page', 'chrome-devtools__evaluate_script'].some(name => !context.tools.canUseDynamic(name))) {
      throw new Error('Author testing requires an owner-held session with managed browser tools enabled.')
    }
    const signal = AbortSignal.any([context.signal, context.tools.dynamicSignal])
    return this.withImports(context.tools.dynamicOwner, signal, async () => {
      signal.throwIfAborted()
      const instance = this.browsers.resolve(context.tools)
      if (typeof instance === 'string') throw new Error(instance)
      let phase = 'managed browser setup'
      let setupFailure: string | undefined
      let pageId: number | undefined
      try {
        const imported = await this.withImports(instance.tools, signal, () =>
          this.loadByName('chrome-devtools', instance.tools, [], { signal, cwd: context.cwd ?? this.workspace }))
        if (typeof imported === 'string') { setupFailure = imported; throw new Error('Managed browser setup failed') }
        const tools = ['chrome-devtools__new_page', 'chrome-devtools__evaluate_script'].map(name => {
          const tool = instance.tools.activeDynamicTools().find(tool => tool.name === name)
          if (!(tool instanceof McpToolAdapter)) throw new Error(`Required managed browser adapter ${name} is unavailable.`)
          return tool
        })
        const validators = tools.map(tool => new AjvJsonSchemaValidator().getValidator(tool.parameters as JsonSchemaType))
        phase = 'approved app startup'
        const { url } = await open()
        const origin = new URL(url).origin
        const requests: Record<string, unknown>[] = [
          { url },
          { function: `async () => {
            if (location.origin !== ${JSON.stringify(origin)}) throw new Error('App origin changed');
            const sdk = await import('/_shadow/sdk.js');
            const status = await sdk.status();
            if (status.id !== ${JSON.stringify(identity.id)} || status.revision !== ${JSON.stringify(identity.revision)}) throw new Error('App revision changed');
            return { connected: true };
          }` },
        ]
        // Private handoff stays inside this admitted native operation, outside tool hooks/transcripts.
        // Subsequent agent interactions use the normal invoke_tool gateway and its Work guard.
        for (let i = 0; i < tools.length; i++) {
          phase = i === 0 ? 'private app navigation' : 'SDK handshake'
          signal.throwIfAborted()
          if (!validators[i](requests[i]).valid) throw new Error('App browser adapter contract changed.')
          const result = await tools[i].execute(requests[i], { ...context, signal, tools: instance.tools })
          if (typeof result !== 'string' && result.isError || /^(Error|Blocked):/.test(toolResultText(result))) {
            throw new Error('App browser handshake failed.')
          }
          if (i === 0) {
            pageId = selectedAppPage(result, origin)
            if (Object.hasOwn(tools[1].parameters.properties, 'pageId')) requests[1].pageId = pageId
          }
        }
        signal.throwIfAborted()
        return { ...this.browserReceipt(instance), pageId }
      } catch {
        // This is a borrowed existing binding, not a temporary browser resource.
        // A navigation/SDK failure must not disconnect unrelated pages or their RPCs.
        // Do not guess which page to close after an ambiguous new_page outcome.
        // Clean up only the page positively identified as created by this handoff,
        // using the caller's existing close_page permission. A cancelled/expired
        // binding or unknown new_page outcome is left for explicit inspection.
        if (pageId !== undefined && !signal.aborted && instance.active &&
          context.tools.canUseDynamic('chrome-devtools__close_page')) {
          const close = instance.tools.activeDynamicTools().find(tool => tool.name === 'chrome-devtools__close_page')
          if (close instanceof McpToolAdapter) {
            const args = { pageId }
            const validate = new AjvJsonSchemaValidator().getValidator(close.parameters as JsonSchemaType)
            if (validate(args).valid) {
              try { await close.execute(args, { ...context, signal, tools: instance.tools }) }
              catch { /* Keep the original sanitized failure; never disconnect the shared binding. */ }
            }
          }
        }
        // Adapter errors can echo the private launch URL. Never return them to the model.
        signal.throwIfAborted()
        throw new Error(`Could not open the approved app during ${phase}. ${setupFailure ?? 'Inspect app status and browser availability; the app and its new page may still be open. The existing browser binding is retained.'}`)
      }
    })
  }

  resolveInvocationTools(toolName: string, context: ExecutionContext, instance?: string): SessionTools | string {
    const scope = this.scopedBuiltins.get(toolName)
    if (scope && !scope(context)) return 'Error: this tool requires an active binding for the current turn.'
    const managedName = toolName.split('__')[0]
    const managedEntry = this.builtins.get(managedName)
    if (managedEntry && isMcpLoadable(managedEntry) && managedEntry.managed) {
      if (!context.tools.canUseDynamic(toolName)) return 'Error: source is unavailable for this role.'
      try { managedEntry.managed.authorize(context) } catch (error) { return `Error: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!toolName.startsWith('chrome-devtools__') || !this.sessionBrowsersEnabled()) {
      return instance === undefined ? context.tools : 'Error: instance is supported only for the built-in session browser.'
    }
    const denied = this.contextError(`${VIRTUAL_TOOLS_PREFIX}chrome-devtools`, context)
    if (denied) return denied
    if (!context.tools.canUseDynamic(toolName)) return `Error: dynamic tool "${toolName}" is not available for this agent type.`
    const target = this.browsers.resolve(context.tools, instance)
    return typeof target === 'string' ? target : target.tools
  }

  isBuiltinName(name: string): boolean {
    return this.builtins.has(name) || [...this.builtins.values()].some(entry =>
      isFactoryLoadable(entry) ? entry.contracts?.some(tool => tool.name === name)
        : !isMcpLoadable(entry) && !isScriptLoadable(entry) && entry.name === name)
  }

  registerBuiltin(name: string, entry: LoadableEntry, available?: (context: ExecutionContext) => boolean): void {
    if (this.configured.has(name) || [...this.sessions].some(tools => this.skillTools.get(tools)?.has(name))) {
      throw new Error(`Built-in source "${name}" conflicts with an installed catalog source`)
    }
    this.builtins.set(name, entry)
    if (available) this.scopedBuiltins.set(name, available)
    this.loadable.set(name, entry)
  }

  private catalogFor(tools: SessionTools): Map<string, LoadableEntry> {
    return new Map([...this.loadable, ...(this.folderSources.get(tools)?.entries ?? []), ...(this.skillTools.get(tools) ?? [])])
  }

  clearFolderMcpTools(tools: SessionTools): void {
    for (const tool of tools.activeDynamicTools()) {
      if (/^folder-[a-f0-9]{16}-.*__/.test(tool.name)) tools.unregister(tool.name)
    }
    this.folderSources.delete(tools)
  }

  private async prepareFolder(tools: SessionTools, folderId?: string): Promise<void> {
    if (!this.resolveFolder || (this.folderSources.has(tools) && this.folderSources.get(tools)?.id === folderId)) return
    const folder = folderId ? this.resolveFolder(folderId) : undefined
    const sources = folder ? await discoverFolderMcp(folder) : []
    if (sources.some(source => this.loadable.has(source.config.name))) throw new Error('Folder MCP namespace conflicts with a Project source; rename the Project source.')
    const names = new Set(sources.map(source => source.config.name))
    for (const tool of tools.activeDynamicTools()) {
      const server = tool.name.split('__')[0]
      if (/^folder-[a-f0-9]{16}-/.test(server) && !names.has(server)) tools.unregister(tool.name)
    }
    // Retain connections until owner sleep: captured children may still hold adapters.
    // Only this session's overlay loses the old names; never revoke a borrowed child handle.
    this.folderSources.set(tools, { id: folderId, entries: new Map(sources.map(source => [source.config.name, { config: source.config, folderSource: source }])) })
  }

  /** Drop only this session's selected-folder imports; captured child/in-flight handles retain their scope. */
  clearFolderSkillTools(tools: SessionTools): void {
    const entries = this.skillTools.get(tools)
    if (!entries) return
    for (const [name, entry] of entries) if (entry.folderScope) {
      entries.delete(name)
      tools.unregister(name)
    }
  }

  private skillDirectory(entry: ScriptLoadable): SkillDirectoryResolver {
    return entry.directory ? name => name === entry.script.skill ? entry.directory : undefined : this.getSkillDirectory
  }

  async registerSkillTools(skill: Skill, context: ExecutionContext): Promise<string[]> {
    if (skill.folderScope && skill.folderScope.folderId !== context.folderId) throw new Error('Folder skill scope changed; read it again in the current folder')
    if (skill.meta.toolsError) throw new Error(`Invalid tools in skill "${skill.meta.name}": ${skill.meta.toolsError}`)
    const declarations = SkillToolDeclarationsSchema.parse(skill.meta.tools ?? {})
    if (Object.keys(declarations).length && context.remoteWorkdir) throw new Error('Skill scripts require a local workdir')
    if (skill.meta.admin && !context.admin) throw new Error('This skill requires an admin session')
    if (this.projectId && context.projectId !== this.projectId) throw new Error('Skill tool Project binding mismatch')
    const signal = AbortSignal.any([context.signal, context.tools.dynamicSignal])
    return this.withImports(context.tools, signal, async () => {
      const snapshot = Object.keys(declarations).length ? readSkillDirectory(skill.dirPath) : undefined
      if (snapshot) {
        const parsed = parseSkillFile(snapshot.files['SKILL.md'].toString('utf8'), basename(skill.dirPath))
        if (!isDeepStrictEqual(parsed.meta, skill.meta) || parsed.body !== skill.body) {
          throw new Error('Skill changed while reading; read the skill again before invoking its tools')
        }
      }
      const current = this.skillTools.get(context.tools) ?? new Map<string, ScriptLoadable>()
      const next = new Map<string, ScriptLoadable>()
      for (const [name, declaration] of Object.entries(declarations)) {
        assertImportPolicy(declaration.imports, context.tools.allowedModules ?? declaration.imports)
        if (!context.tools.has('invoke_tool') || !context.tools.canUseDynamic(name)) {
          throw new Error(`Skill tool "${name}" is not available for this agent type`)
        }
        const previous = current.get(name)
        if (context.tools.has(name) || this.loadable.has(name) || this.isBuiltinName(name) || name === 'import_tool' || name === 'install_tool' ||
          (previous && (previous.script.skill !== skill.meta.name || previous.folderScope?.folderId !== skill.folderScope?.folderId)) ||
          (!previous && context.tools.hasDynamic(name))) {
          throw new Error(`Skill tool "${name}" conflicts with an existing tool; choose another frontmatter alias`)
        }
        const source = await resolveSkillToolSource(skill.meta.name, declaration.source, skill.folderScope ? name => name === skill.meta.name ? skill.dirPath : undefined : this.getSkillDirectory)
        const sourceVersion = snapshot!.revision
        const code = snapshot!.files[relative(skill.dirPath, source).replaceAll('\\', '/')]?.toString('utf8')
        if (code === undefined) throw new Error('Skill source changed while reading; read the skill again')
        const script = { ...declaration, source, skill: skill.meta.name, admin: skill.meta.admin }
        next.set(name, previous?.resource.active && previous.sourceVersion === sourceVersion && isDeepStrictEqual(previous.script, script)
          ? previous : { script, sourceVersion, code, resource: { active: true }, ...(skill.folderScope ? { directory: skill.dirPath, folderScope: skill.folderScope } : {}) })
      }
      signal.throwIfAborted()
      if (snapshot && readSkillDirectory(skill.dirPath).revision !== snapshot.revision) {
        throw new Error('Skill changed while reading; read the skill again before invoking its tools')
      }
      for (const [name, entry] of current) {
        if (entry.script.skill === skill.meta.name && entry.folderScope?.folderId === skill.folderScope?.folderId && next.get(name) !== entry) {
          entry.resource.active = false
          current.delete(name)
        }
      }
      for (const [name, entry] of next) current.set(name, entry)
      this.skillTools.set(context.tools, current)
      return [...next.keys()]
    })
  }

  async updateMcpServers(servers: McpServerConfig[]): Promise<void> {
    for (const tools of this.sessions) {
      for (const server of servers) {
        if (this.skillTools.get(tools)?.has(server.name)) {
          throw new Error(`MCP source "${server.name}" conflicts with an active skill tool; choose another server name`)
        }
      }
    }
    const next = new Map<string, McpLoadable>()
    for (const server of servers) {
      const builtin = this.builtins.get(server.name)
      if (builtin && isMcpLoadable(builtin) && builtin.managed) throw new Error(`MCP source "${server.name}" is reserved for its host-managed builtin`)
      const config = parseMcpServerConfig(server.name, server)
      if (next.has(config.name)) throw new Error(`Duplicate MCP server "${config.name}"`)
      const existing = this.configured.get(config.name)
      next.set(config.name, existing && JSON.stringify(existing.config) === JSON.stringify(config)
        ? existing : { config })
    }
    const changed = new Set<string>()
    for (const name of new Set([...this.configured.keys(), ...next.keys()])) {
      if (this.configured.get(name) === next.get(name)) continue
      changed.add(name)
      const entry = next.get(name) ?? this.builtins.get(name)
      if (entry) this.loadable.set(name, entry)
      else this.loadable.delete(name)
    }
    this.configured.clear()
    for (const [name, entry] of next) this.configured.set(name, entry)
    const results = await Promise.allSettled([...this.sessions].map(tools => tools.invalidateMcpServers(changed)))
    const failures = results.filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'MCP catalog updated, but old connection cleanup failed')
  }

  catalogEntries(tools: SessionTools): Array<{ name: string; content: string }> {
    const entries = new Map<string, { name: string; content: string }>()
    for (const summary of this.sourceCatalogEntries(tools)) {
      if (this.scopedBuiltins.has(summary.name)) continue
      const entry = this.catalogFor(tools).get(summary.name)!
      const contracts = isFactoryLoadable(entry) ? entry.contracts ?? []
        : isMcpLoadable(entry) ? [] : [isScriptLoadable(entry) ? { name: summary.name, ...entry.script } : entry]
      if (!contracts.length) {
        const name = `@sources__/${summary.name}`
        entries.set(name, { name, content: JSON.stringify({ ...JSON.parse(summary.content), kind: 'source', initialize: { source: summary.name, args: {} } }) })
      }
      for (const tool of contracts) {
        if (!tools.canUseDynamic(tool.name)) continue
        entries.set(tool.name, { name: tool.name, content: JSON.stringify({ ...JSON.parse(summary.content),
          name: tool.name, description: tool.description, parameters: tool.parameters }) })
      }
    }
    return [...entries.values()]
  }

  private sourceCatalogEntries(tools: SessionTools): Array<{ name: string; content: string }> {
    if ((!tools.has('read') && !tools.has('import_tool') && !tools.has('search')) || !tools.has('invoke_tool')) return []
    return [...this.catalogFor(tools)].map(([name, entry]) => ({
      name,
      content: JSON.stringify({
        source: `${VIRTUAL_TOOLS_PREFIX}${name}`,
        kind: isMcpLoadable(entry) ? 'mcp' : isScriptLoadable(entry) ? 'script' : 'tool',
        ...(isScriptLoadable(entry) ? { skill: entry.script.skill } : {}),
        description: isMcpLoadable(entry)
          ? entry.config.description ?? `MCP server ${entry.config.name} (${entry.config.transport})`
          : isFactoryLoadable(entry) ? `On-demand tool ${name}`
          : isScriptLoadable(entry) ? entry.script.description : entry.description,
      }),
    }))
  }

  readCatalog(name: string, tools: SessionTools): string {
    const entries = this.catalogEntries(tools)
    if (!name) return this.toolEntryList(entries)
    return entries.find(entry => entry.name === name)?.content ?? `Error: unknown or unavailable source "${name}".`
  }

  /** Lists are lightweight entries, not a bulk contract export. Search keeps full content. */
  private toolEntryList(entries: Array<{ name: string; content: string }>): string {
    const summaries = entries.filter(entry => !entry.name.startsWith('@sources__/')).map(entry => {
      const { name, description } = JSON.parse(entry.content)
      return JSON.stringify({ name, description })
    })
    return [
      'Tool entries (name and description). Read v:tools/<tool-name> for the full contract.',
      'Initialization sources (including sources without known tools): v:tools/@sources__. Discovery does not initialize them.',
      ...summaries,
      ...(summaries.length ? [] : ['No dynamic tool entries are available for this agent.']),
    ].join('\n')
  }

  async readVirtual(path: string, context: ExecutionContext): Promise<string> {
    const entries = await this.virtualEntries(context, { subpath: path })
    if (!path) return this.toolEntryList(entries)
    if (path === '@sources__') return entries.map(entry => entry.content).join('\n') || 'No dynamic sources are available for this agent.'
    const entry = entries.find(entry => entry.name === path)
    if (!entry) throw new Error('Unknown or unavailable tool metadata path. Search with handler "glob" and path "v:tools" for current paths.')
    return entry.content
  }

  /** Canonical discovery is tool-name based; old source paths are read-only aliases. */
  async virtualEntries(context: ExecutionContext, options?: VirtualListOptions): Promise<VirtualEntry[]> {
    if (!context.remoteWorkdir) await this.prepareFolder(context.tools, context.folderId)
    const path = options?.subpath ?? ''
    const sourcePath = path === '@sources__' || path.startsWith('@sources__/')
    const selected = path.split('/')[0]
    const catalog = this.catalogFor(context.tools)
    // Preserve stored Skill/browser documentation links and source-scoped searches.
    const selectedEntry = catalog.get(selected)
    const exactTool = selectedEntry && (isFactoryLoadable(selectedEntry)
      ? selectedEntry.contracts?.some(tool => tool.name === selected) || context.tools.hasDynamic(selected)
      : !isMcpLoadable(selectedEntry))
    if (!sourcePath && selectedEntry &&
      (path.includes('/') || !exactTool)) {
      return this.sourceEntries(context, options)
    }
    // A concrete contract read must not scan unrelated MCP indexes.
    let owners: Set<string> | undefined
    if (sourcePath && path !== '@sources__') owners = new Set([path.slice('@sources__/'.length)])
    else if (!sourcePath && path) {
      let toolName: string
      try { toolName = decodeURIComponent(selected) } catch { return [] }
      owners = new Set([...catalog].filter(([key, owner]) => isFactoryLoadable(owner)
        ? owner.contracts?.some(tool => tool.name === toolName) || key === toolName
        : isMcpLoadable(owner) ? toolName.startsWith(`${owner.config.name}__`)
        : isScriptLoadable(owner) ? key === toolName : owner.name === toolName).map(([key]) => key))
    }
    const raw = await this.sourceEntries(context, { ...options, subpath: undefined }, owners)
    const flattened = new Map<string, VirtualEntry>()
    for (const entry of raw) {
      const metadata = JSON.parse(entry.content)
      if (metadata.name) {
        if (sourcePath) continue
        const name = `${encodeURIComponent(metadata.name)}${metadata.instance ? `/${metadata.instance}` : ''}`
        if (path && name !== path && !name.startsWith(`${path}/`)) continue
        flattened.set(name, { ...entry, name, content: options?.content === false ? '' : entry.content })
      } else if (sourcePath || entry.warning) {
        const owner = catalog.get(entry.name)
        if (sourcePath && owner && !isMcpLoadable(owner) && !isFactoryLoadable(owner)) continue
        const name = `@sources__/${entry.name}`
        if (sourcePath && path !== '@sources__' && path !== name) continue
        if (!sourcePath && path) continue
        flattened.set(name, { ...entry, name, content: JSON.stringify({
          ...metadata, kind: 'source',
          initialize: { source: entry.name, args: {} },
          tools: metadata.tools?.map((value: string) => {
            const child = raw.find(candidate => `${VIRTUAL_TOOLS_PREFIX}${candidate.name}` === value)
            if (!child) return value
            const tool = JSON.parse(child.content)
            return `${VIRTUAL_TOOLS_PREFIX}${encodeURIComponent(tool.name)}${tool.instance ? `/${tool.instance}` : ''}`
          }),
        }, null, 2) })
      }
    }
    // JSON-config imports and factory siblings may not have a catalog key.
    if (!sourcePath && !context.remoteWorkdir) for (const tool of context.tools.activeDynamicTools()) {
      const name = encodeURIComponent(tool.name)
      const hasOwner = [...catalog].some(([key, owner]) => isFactoryLoadable(owner)
        ? owner.contracts?.some(contract => contract.name === tool.name)
        : isMcpLoadable(owner) ? tool.name.startsWith(`${owner.config.name}__`)
        : isScriptLoadable(owner) ? key === tool.name : owner.name === tool.name)
      if (hasOwner || flattened.has(name) || (path && path !== name)) continue
      flattened.set(name, { name, content: options?.content === false ? '' : JSON.stringify({
        name: tool.name, description: tool.description, parameters: tool.parameters,
      }, null, 2) })
    }
    return [...flattened.values()]
  }

  private async sourceEntries(context: ExecutionContext, options?: VirtualListOptions, owners?: Set<string>): Promise<VirtualEntry[]> {
    if (!context.remoteWorkdir) await this.prepareFolder(context.tools, context.folderId)
    const requester = context.tools
    const signal = AbortSignal.any([context.signal, requester.dynamicSignal, requester.ownerSignal])
    signal.throwIfAborted()
    if ((!requester.has('read') && !requester.has('search')) || !requester.has('invoke_tool')) {
      throw new Error('Tool metadata is not available for this agent type.')
    }
    const selected = options?.subpath?.split('/')[0]
    const entries: VirtualEntry[] = []
    const metadata = this.sourceCatalogEntries(requester)
    for (const [name, entry] of this.catalogFor(requester)) {
      if ((selected && name !== selected) || (owners && !owners.has(name))) continue
      signal.throwIfAborted()
      const available = this.scopedBuiltins.get(name)
      if (available && !available(context)) continue
      const source = `${VIRTUAL_TOOLS_PREFIX}${name}`
      const children: VirtualEntry[] = []
      let warning: string | undefined
      const add = (tool: { name: string; description: string; parameters: unknown; readOnlyPolicy?: McpReadOnlyPolicy }, instance?: string, indexedAt?: string) => {
        if (!requester.canUseDynamic(tool.name)) return
        const path = `${name}/${instance ? `${instance}/` : ''}${encodeURIComponent(tool.name)}`
        children.push({
          name: path,
          content: JSON.stringify({
            name: tool.name, source, instance,
            ...(options?.content === false ? {} : { indexedAt, description: tool.description, parameters: tool.parameters,
              ...(tool.readOnlyPolicy ? { readOnlyPolicy: { ...tool.readOnlyPolicy, readOnly: tool.readOnlyPolicy.readOnly ?? null } } : {}),
            }),
          }, null, 2),
        })
      }
      const denied = this.contextError(source, context)
      if (denied) {
        warning = denied
      } else {
        try {
          if (isMcpLoadable(entry)) {
            const browser = name === 'chrome-devtools' && this.sessionBrowsersEnabled()
            const active = browser
              ? this.browsers.list(requester).flatMap(instance => instance.tools.activeDynamicTools().map(tool => ({ tool, instance: instance.id })))
              : requester.activeDynamicTools().filter(tool => tool.name.startsWith(`${entry.config.name}__`)).map(tool => ({ tool, instance: undefined }))
            if (active.length) {
              for (const { tool, instance } of active) add(tool, instance)
            } else if (browser) {
              warning = 'Browser tools are not initialized. Use browser_setup explicitly; search never launches a browser.'
            } else {
              const indexed = await this.mcpIndex.read(entry.config)
              signal.throwIfAborted()
              if (indexed) {
                for (const info of indexed.tools) {
                  if (chromeToolAllowed(entry.config, info) && (!entry.toolFilter || entry.toolFilter.has(info.name))) add(mcpToolContract(entry.config, info), undefined, indexed.indexedAt)
                }
              } else {
                warning = `Tool metadata is not indexed. Call invoke_tool({source: ${JSON.stringify(name)}, args: {}}) to initialize the configured service and return contracts without executing a tool; then invoke_tool with a returned exact tool name. Search never connects services.`
              }
            }
          } else if (isFactoryLoadable(entry)) {
            const contracts = entry.contracts ?? requester.activeDynamicTools().filter(tool => tool.name === name)
            for (const tool of contracts) add(tool)
            if (!contracts.length) warning = 'On-demand source has no static metadata; search does not initialize it.'
          } else if (!isScriptLoadable(entry) || entry.resource.active && (!entry.script.admin || context.admin)) {
            add(isScriptLoadable(entry) ? { name, ...entry.script } : entry)
          }
        } catch (error) {
          signal.throwIfAborted()
          warning = mcpFailure(error, { phase: 'read_config', source, config: isMcpLoadable(entry) ? entry.config : undefined }).message
        }
      }
      const summary = metadata.find(item => item.name === name)
      if (summary) entries.push({
        name,
        content: JSON.stringify({
          ...JSON.parse(summary.content),
          tools: children.map(child => `${VIRTUAL_TOOLS_PREFIX}${child.name}`),
          ...(warning ? { warning } : {}),
        }, null, 2),
        warning,
      })
      entries.push(...children)
    }
    signal.throwIfAborted()
    return entries
  }

  getChatTextDisplay(args: Record<string, unknown>): string {
    const extra = Array.isArray(args.args) && args.args.length > 0
      ? ` ${(args.args as string[]).join(' ')}`
      : ''
    return `🔌 ${String(args.source ?? '')}${extra}`
  }

  async importSource(
    args: Record<string, unknown>,
    tools: SessionTools,
    options: { signal?: AbortSignal; cwd?: string } = {},
  ): Promise<string> {
    const signal = options.signal ? AbortSignal.any([options.signal, tools.dynamicSignal]) : tools.dynamicSignal
    return this.withImports(tools, signal, () => this.performImport(args, tools, { signal, cwd: options.cwd }))
  }

  private async withImports<T>(tools: SessionTools, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    if (!this.sessions.has(tools)) {
      this.sessions.add(tools)
      tools.onReset(() => {
        this.sessions.delete(tools)
        for (const entry of this.skillTools.get(tools)?.values() ?? []) entry.resource.active = false
        this.skillTools.delete(tools)
      })
    }
    const pending = (this.imports.get(tools) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        signal.throwIfAborted()
        return action()
      })
    this.imports.set(tools, pending)
    try {
      return await pending
    } finally {
      if (this.imports.get(tools) === pending) this.imports.delete(tools)
      const instance = this.browsers.forTools(tools)
      if (signal.aborted && instance && !instance.adapterReady) await this.browsers.close(instance.owner, instance)
    }
  }

  private async performImport(
    args: Record<string, unknown>,
    tools: SessionTools,
    options: ImportOptions,
  ): Promise<string> {
    const path = typeof args.source === 'string' ? args.source : undefined
    if (args.args !== undefined && (!Array.isArray(args.args) || !args.args.every(arg => typeof arg === 'string'))) {
      return 'Error: args must be an array of strings.'
    }
    if (args.server !== undefined && (typeof args.server !== 'string' || !args.server.trim())) {
      return 'Error: server must be a nonempty string.'
    }
    const extraArgs: string[] = Array.isArray(args.args) ? args.args : []

    if (!path) {
      return 'Error: `source` is required. Use v:tools/<name> for registered tools or .json for MCP config files.'
    }

    // Virtual tool path: v:tools/<name>
    if (path.startsWith(VIRTUAL_TOOLS_PREFIX)) {
      if (args.server !== undefined) return 'Error: server selects an entry in a JSON config; omit it for virtual sources.'
      const name = path.slice(VIRTUAL_TOOLS_PREFIX.length)
      if (!name) {
        return this.readCatalog('', tools)
      }
      const entry = this.loadable.get(name)
      const result = await this.loadByName(name, tools, extraArgs, options)
      if (typeof result === 'string') return result
      const summary = entry && isMcpLoadable(entry)
        ? `Loaded ${result.length} tool(s) from MCP server "${name}" for this session.`
        : `Tool "${name}" loaded for this session.`
      const browser = name === 'chrome-devtools' ? this.browsers.list(tools)[0] : undefined
      return `${summary}${browser ? ` Browser instance: ${browser.id}.` : ''}\n${toolInvocationContract(result)}`
    }

    // JSON MCP config file
    if (path.endsWith('.json')) {
      if (this.canLoad) return `Error: ${LOCAL_EXECUTOR_DISABLED} MCP configuration imports are unavailable.`
      return await this.loadFromJsonConfig(path, tools, extraArgs, args.server, options)
    }

    return `Error: unrecognized source "${path}". Declare scripts in SKILL.md and read the skill, then use v:tools/<name>; MCP configurations use .json.`
  }

  async execute(
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<string> {
    if (!context.remoteWorkdir) await this.prepareFolder(context.tools, context.folderId)
    const error = this.contextError(String(args.source ?? ''), context)
    if (error) return error
    return await this.importSource(args, context.tools, { signal: context.signal, cwd: context.cwd ?? this.workspace })
  }

  private contextError(source: string, context: ExecutionContext): string | undefined {
    if (context.remoteWorkdir &&
      (!source.startsWith(VIRTUAL_TOOLS_PREFIX) || !this.canInvokeFromRemote(source.slice(VIRTUAL_TOOLS_PREFIX.length)))) {
      return 'Error: remote workdirs can import only the built-in Project-Home session tool.'
    }
    const name = source.startsWith(VIRTUAL_TOOLS_PREFIX) ? source.slice(VIRTUAL_TOOLS_PREFIX.length) : ''
    const available = this.scopedBuiltins.get(name)
    if (available && !available(context)) return 'Error: this tool requires an active binding for the current turn.'
    const entry = this.loadable.get(name)
    if (entry && isMcpLoadable(entry)) {
      if (entry.managed) {
        try { entry.managed.authorize(context) } catch (error) { return `Error: ${error instanceof Error ? error.message : String(error)}` }
      }
      if (entry.config.name === 'chrome-devtools') {
        if (context.projectId !== this.projectId) return 'Error: import tool Chrome project binding mismatch'
        const scope = getProjectScope()
        if (this.scope?.closed || (scope && (scope.projectId !== this.projectId || (this.scope && scope !== this.scope)))) {
          return 'Error: Chrome Project binding mismatch or expired runtime.'
        }
      }
    }
    return undefined
  }

  canInvokeFromLayerFS(toolName: string): boolean {
    const entry = this.builtins.get(toolName)
    if (entry) return this.loadable.get(toolName) === entry && !isMcpLoadable(entry) && !isFactoryLoadable(entry) && !isScriptLoadable(entry) && entry.supportsLayerFSWorkdir === true
    const owners = [...this.loadable].filter(([, candidate]) => isFactoryLoadable(candidate) && candidate.contracts?.some(tool => tool.name === toolName))
    if (owners.length !== 1) return false
    const [name, owner] = owners[0]
    return this.builtins.get(name) === owner && isFactoryLoadable(owner) && owner.contracts?.some(tool => tool.name === toolName && tool.supportsLayerFSWorkdir === true) === true
  }

  canInvokeFromRemote(toolName: string): boolean {
    const layerfs = this.loadable.get('layerfs')
    if (layerfs && layerfs === this.builtins.get('layerfs') && isFactoryLoadable(layerfs) && (toolName === 'layerfs' || layerfs.contracts?.some(tool => tool.name === toolName && tool.supportsRemoteWorkdir === true))) return true
    const workspace = this.loadable.get(toolName)
    if (['workspace_use', 'workspace_fork'].includes(toolName) && workspace && workspace === this.builtins.get(toolName) && !isMcpLoadable(workspace) && !isFactoryLoadable(workspace) && !isScriptLoadable(workspace) && workspace.supportsRemoteWorkdir === true) return true
    const entry = this.loadable.get(toolName)
    return (toolName === 'session_create' || toolName === 'session_expose' || toolName === 'session' || toolName === 'context_handoff' || isWorkTool(toolName) || isResourcePoolTool(toolName)) && entry !== undefined && entry === this.builtins.get(toolName) &&
      !isMcpLoadable(entry) && !isFactoryLoadable(entry) && !isScriptLoadable(entry) && entry.supportsRemoteWorkdir === true
  }

  authorizeChildDesktop?: (context: ExecutionContext) => void

  /** Explicit source initialization returns contracts, never executes an MCP tool. */
  async initializeSource(name: string, args: Record<string, unknown>, context: ExecutionContext, explicit = false): Promise<string | undefined> {
    if (context.remoteWorkdir && name !== 'layerfs') {
      if (!explicit) return undefined
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(name) || ['chrome-devtools', 'browser_setup'].includes(name)) return 'Error: this managed source is unavailable for remote workdirs.'
      if (!context.tools.canUseDynamic(name) || Object.keys(args).length) return 'Error: Child MCP source initialization denied.'
      try {
        const authorize = name === 'agent-desktop' ? this.authorizeChildDesktop : undefined
        if (name === 'agent-desktop' && !authorize) return 'Error: Child desktop authorization unavailable.'
        const tools = await initializeChildMcp(name, context, authorize)
        return `Initialized Child MCP source ${name}; no tool executed.\n${toolInvocationContract(tools)}`
      } catch {
        return 'Error: Child MCP source unavailable; check the selected device and local source grant. No Main fallback.'
      }
    }
    if (context.remoteWorkdir && !this.canInvokeFromRemote(name)) return undefined
    if (!context.remoteWorkdir) await this.prepareFolder(context.tools, context.folderId)
    const entry = this.catalogFor(context.tools).get(name)
    if (!entry || (!isMcpLoadable(entry) && !(explicit && isFactoryLoadable(entry)))) return undefined
    if (Object.keys(args).length) return 'Error: source initialization requires args: {}; invoke a returned exact tool name to execute a tool.'
    if (!context.tools.canUseDynamic(name)) return 'Error: MCP source is unavailable for this agent type.'
    const denied = this.contextError(`${VIRTUAL_TOOLS_PREFIX}${name}`, context)
    if (denied) return denied
    const signal = AbortSignal.any([context.signal, context.tools.dynamicSignal])
    const result = await this.withImports(context.tools, signal, () => this.loadByName(name, context.tools, [], { signal, cwd: context.cwd }))
    return typeof result === 'string' ? result : `Initialized ${isMcpLoadable(entry) ? 'MCP ' : ''}source ${name}; no tool executed.\n${toolInvocationContract(result)}`
  }

  /** Import the catalog entry that owns a dynamic tool name, when determinable. */
  async importForInvocation(
    toolName: string,
    sessionTools: SessionTools,
    signal?: AbortSignal,
    cwd?: string,
    folderId?: string,
  ): Promise<string | undefined> {
    await this.prepareFolder(sessionTools, folderId)
    if (!sessionTools.canUseDynamic(toolName)) return undefined
    if (toolName.startsWith('chrome-devtools__') && this.sessionBrowsersEnabled()) {
      const target = this.browsers.resolve(sessionTools)
      if (typeof target === 'string') return target
      sessionTools = target.tools
    }
    if (sessionTools.hasDynamic(toolName)) return undefined
    const activeSignal = signal ? AbortSignal.any([signal, sessionTools.dynamicSignal]) : sessionTools.dynamicSignal
    const load = (name: string) => this.withImports(sessionTools, activeSignal, async () => {
      if (sessionTools.hasDynamic(toolName)) return undefined
      const result = await this.loadByName(name, sessionTools, [], { signal: activeSignal, cwd })
      return typeof result === 'string' ? result : undefined
    })

    const catalog = this.catalogFor(sessionTools)
    if (catalog.has(toolName)) {
      return await load(toolName)
    }
    const owners = [...catalog].filter(([, entry]) =>
      isFactoryLoadable(entry) ? entry.contracts?.some(tool => tool.name === toolName)
        : !isMcpLoadable(entry) && !isScriptLoadable(entry) && entry.name === toolName)
    if (owners.length > 1) return `Error: ambiguous dynamic tool "${toolName}"; multiple sources advertise this name.`
    if (owners.length === 1) return await load(owners[0][0])

    const separator = toolName.indexOf('__')
    if (separator <= 0) return undefined
    const serverName = toolName.slice(0, separator)
    const unprefixedName = toolName.slice(separator + 2)
    let result: string | undefined

    for (const [catalogName, entry] of this.catalogFor(sessionTools)) {
      if (!isMcpLoadable(entry) || entry.config.name !== serverName) continue
      if (entry.toolFilter && !entry.toolFilter.has(unprefixedName)) continue

      result = await load(catalogName)
      if (sessionTools.hasDynamic(toolName)) return result
      result ??= `Error: tool "${toolName}" is not advertised by server "${serverName}". Search with handler "grep" and path "v:tools", then read matching paths for current tool IDs.`
    }
    return result
  }

  private async loadByName(
    name: string,
    tools: SessionTools,
    extraArgs: string[],
    options: ImportOptions,
  ): Promise<Tool[] | string> {
    const catalog = this.catalogFor(tools)
    const entry = catalog.get(name)
    if (!entry) {
      const owners = [...catalog].filter(([, candidate]) => isFactoryLoadable(candidate)
        ? candidate.contracts?.some(tool => tool.name === name)
        : isMcpLoadable(candidate)
          ? name.startsWith(`${candidate.config.name}__`) && (!candidate.toolFilter || candidate.toolFilter.has(name.slice(candidate.config.name.length + 2)))
          : !isScriptLoadable(candidate) && candidate.name === name)
      if (owners.length === 1) return this.loadByName(owners[0][0], tools, extraArgs, options)
      if (owners.length > 1) return `Error: ambiguous dynamic tool "${name}"; multiple sources advertise this name.`
      const available = [...this.loadable.keys()]
      const hint = available.length > 0
        ? ` Available: ${available.join(', ')}`
        : ' No tools are currently available to load.'
      return `Unknown tool "${name}".${hint}`
    }

    if (this.canLoad && !this.canLoad(entry)) return `Error: ${LOCAL_EXECUTOR_DISABLED} Source "${name}" cannot be initialized.`

    if (isMcpLoadable(entry)) {
      if (name === 'chrome-devtools' && this.sessionBrowsersEnabled()) {
        const instance = this.browsers.resolve(tools)
        if (typeof instance === 'string') return instance
        instance.fileRoot ??= options.cwd ?? this.workspace
        if (extraArgs.length && instance.importArgs && !isDeepStrictEqual(extraArgs, instance.importArgs)) {
          return 'Error loading project Chrome: browser instance startup arguments are fixed. Close it before changing preload arguments. Use browser_setup for separately routed browser targets.'
        }
        const instanceArgs = instance.importArgs ?? extraArgs
        const load = async () => {
          const signal = AbortSignal.any([options.signal, instance.tools.dynamicSignal])
          try {
            const result = await this.loadMcp(name, entry, instance.tools, instanceArgs, { ...options, signal })
            signal.throwIfAborted()
            if (typeof result !== 'string') {
              instance.adapterReady = true
              instance.importArgs = [...instanceArgs]
            } else if (!instance.adapterReady) await this.browsers.close(instance.owner, instance)
            return result
          } catch (error) {
            if (!instance.adapterReady) {
              try { await this.browsers.close(instance.owner, instance) }
              catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Browser setup and cleanup failed') }
            }
            throw error
          }
        }
        return tools === instance.tools ? load() : this.withImports(instance.tools, options.signal, load)
      }
      return await this.loadMcp(name, entry, tools, extraArgs, options)
    }

    if (isFactoryLoadable(entry)) {
      return await this.loadFactory(name, entry, tools, options)
    }

    if (isScriptLoadable(entry)) {
      await resolveSkillToolSource(entry.script.skill, entry.script.source, this.skillDirectory(entry))
      this.assertCurrentSkill(entry)
      if (tools.hasDynamic(name)) return tools.activeDynamicTools().filter(tool => tool.name === name)
      if (extraArgs.length) return 'Error: skill scripts do not accept import-time arguments; pass arguments to invoke_tool.'
      return this.loadScript(entry.script, entry.code, tools, options, name, entry.resource, async context => {
        if (entry.folderScope && context.folderId !== entry.folderScope.folderId) throw new Error('Folder skill belongs to a superseded working context; read a current skill')
        if (!entry.resource.active) throw new Error('Skill tool registration expired; read the skill again')
        if (entry.script.admin && !context.admin) throw new Error('This skill requires an admin session')
        if (context.remoteWorkdir) throw new Error('Skill scripts require a local workdir')
        if (this.projectId && context.projectId !== this.projectId) throw new Error('Skill tool Project binding mismatch')
        await resolveSkillToolSource(entry.script.skill, entry.script.source, this.skillDirectory(entry))
        this.assertCurrentSkill(entry)
      })
    }

    // Plain Tool: same host filter as catalog discovery and invocation. Explicit
    // imports must not advertise/register a contract withheld from this session.
    if (!tools.canUseDynamic(entry.name)) return `Error: tool "${entry.name}" is not available for this agent type.`
    options.signal.throwIfAborted()
    tools.registerDynamic(entry)
    return [entry]
  }

  private async loadMcp(
    name: string,
    entry: McpLoadable,
    sessionTools: SessionTools,
    extraCliArgs: string[],
    options: ImportOptions,
  ): Promise<Tool[] | string> {
    const managedBuiltin = this.builtins.get(name) ?? this.builtins.get(entry.config.name)
    if (managedBuiltin && isMcpLoadable(managedBuiltin) && managedBuiltin.managed && managedBuiltin !== entry) {
      throw new Error('Host-managed MCP source identity cannot be replaced')
    }
    if (entry.managed) {
      if (extraCliArgs.length || entry.configPath || entry.sharedConn || entry.toolFilter) return 'Error: built-in managed MCP startup is fixed.'
      const config = await entry.managed.configuration(sessionTools)
      return this.connectMcp(config, config.name, sessionTools, undefined, options,
        () => this.catalogFor(sessionTools).get(name) === entry, undefined,
        () => entry.managed!.connection(config, sessionTools))
    }
    // If this entry shares a connection with another loadable, resolve it
    const connOwner = entry.sharedConn ?? entry
    const connKey = extraCliArgs.length > 0
      ? `${connOwner.config.name}:${extraCliArgs.join(',')}`
      : connOwner.config.name

    const managedChrome = connOwner.config.name === 'chrome-devtools' || name === 'chrome-devtools'
    if (managedChrome && (this.scope?.closed || (this.scope && getProjectScope() !== this.scope))) {
      return 'Error: Chrome Project binding mismatch or expired runtime.'
    }
    let configArgs: string[]
    try {
      const configPath = entry.configPath ?? connOwner.configPath
      configArgs = configPath ? await readConfigArgs(configPath, managedChrome) : []
    } catch (error) {
      return `Error loading Chrome config: ${error instanceof Error ? error.message : String(error)}`
    }
    let effectiveArgs = [...(connOwner.config.args ?? []), ...configArgs, ...extraCliArgs]
    if (managedChrome) {
      try {
        const bundled = bundledChromeAdapter()
        const [adapterEntry, ...baseArgs] = connOwner.config.args ?? []
        if (connOwner.config.transport !== 'stdio' || connOwner.config.url ||
          connOwner.config.command !== bundled.command || adapterEntry !== bundled.args[0] ||
          !isDeepStrictEqual(connOwner.config.env, bundled.env)) {
          throw new Error('Chrome requires the reviewed bundled adapter')
        }
        const parsed = managedChromeArgs([...baseArgs, ...configArgs, ...extraCliArgs])
        const instance = this.browsers.forTools(sessionTools)
        if (!instance?.active) throw new Error('No browser binding. Use browser_setup discover, then explicitly connect.')
        options.signal.throwIfAborted()
        if (instance.target.mode === 'managed') {
          const expected = browserResource(instance.target, this.projectId!, this.sharedChrome.importedSource())
          if (expected.resourceId !== instance.permission.resourceId || expected.capability !== instance.permission.capability) {
            throw new Error('Managed browser permission no longer matches this profile.')
          }
        }
        const targetArgs = instance.target.mode === 'managed'
          ? attachmentTarget(await this.sharedChrome.ensure(instance.target, options.signal)).arguments
          : instance.target.arguments
        options.signal.throwIfAborted()
        if (instance.target.mode === 'managed') instance.providerEndpoint = targetArgs[0]?.replace(/^--wsEndpoint=/, '')
        effectiveArgs = [adapterEntry, ...parsed.args, '--page-id-routing', ...targetArgs]
      } catch (error) {
        return `Error loading Chrome: ${error instanceof Error ? error.message : String(error)}`
      }
    }

    if (connOwner.config.transport !== 'stdio' && effectiveArgs.length) {
      return 'Error: extra CLI arguments apply only to stdio MCP servers.'
    }
    try {
      const adapters = await this.connectMcp(
        { ...connOwner.config, args: effectiveArgs }, connKey, sessionTools, entry.toolFilter, { ...options, cwd: entry.folderSource?.cwd ?? options.cwd },
        () => this.catalogFor(sessionTools).get(name) === entry && this.browsers.forTools(sessionTools)?.active !== false,
        (this.configured.get(name) === entry || entry.folderSource) && !extraCliArgs.length && !managedChrome ? entry.config : undefined,
      )
      return adapters
    } catch (error) {
      if (!(options.signal.reason instanceof Error && options.signal.reason.name === 'TimeoutError')) {
        options.signal.throwIfAborted()
      }
      return `Error importing MCP server "${name}": ${mcpFailure(error, {
        phase: 'connect', config: connOwner.config, source: `${VIRTUAL_TOOLS_PREFIX}${name}`,
      }).message}`
    }
  }

  private async connectMcp(
    config: McpServerConfig,
    connKey: string,
    sessionTools: SessionTools,
    filter: Set<string> | undefined,
    options: ImportOptions,
    isCurrent: () => boolean = () => true,
    indexConfig?: McpServerConfig,
    connectionFactory?: () => McpConnection,
  ): Promise<Tool[]> {
    const checkCurrent = () => {
      options.signal.throwIfAborted()
      if (!isCurrent()) throw new Error('MCP configuration changed during import; import the source again.')
    }
    checkCurrent()
    const browserRoot = connectionFactory ? undefined : this.browsers.forTools(sessionTools)?.fileRoot
    let cached = sessionTools.getMcpConn(connKey)
    if (cached && (JSON.stringify(cached.conn.config) !== JSON.stringify(config) || cached.conn.workspaceRoot !== browserRoot)) {
      await sessionTools.disconnectMcpConn(connKey)
      cached = undefined
    }
    const connect = async () => {
      checkCurrent()
      // Adapter startup is application-owned; file roots remain session-owned.
      const cwd = config.name === 'chrome-devtools' ? bundledChromeAdapter().cwd : browserRoot ?? options.cwd ?? this.workspace
      const conn = connectionFactory ? connectionFactory() : new McpConnection(config, cwd, browserRoot)
      try {
        await conn.connect(options.signal)
        checkCurrent()
        sessionTools.setMcpConn(connKey, conn, config.args ?? [])
        conn.setToolsChangedHandler(() => {
          if (sessionTools.getMcpConn(connKey)?.conn === conn) sessionTools.invalidateMcpTools(connKey)
        })
        return sessionTools.getMcpConn(connKey)!
      } catch (error) {
        if (sessionTools.getMcpConn(connKey)?.conn === conn) sessionTools.removeMcpConn(connKey)
        const context = { phase: 'connect' as const, config }
        try {
          await conn.disconnect()
        } catch (cleanupError) {
          throw mcpCleanupFailure(error, cleanupError, context)
        }
        throw mcpFailure(error, context)
      }
    }
    cached ??= await connect()
    try {
      const version = cached.version
      const tools = await cached.conn.listTools(options.signal)
      checkCurrent()
      if (sessionTools.getMcpConn(connKey) !== cached || version !== cached.version) {
        throw new Error('MCP tool list changed during import; import the source again.')
      }
      if (indexConfig) {
        await this.mcpIndex.store(indexConfig, tools, options.signal)
        checkCurrent()
        if (sessionTools.getMcpConn(connKey) !== cached || version !== cached.version) {
          throw new Error('MCP tool list changed during index refresh; import the source again.')
        }
      }
      sessionTools.refreshMcpTools(connKey, JSON.stringify(tools))
      const connection = cached.conn
      const adapters = tools.filter(tool => chromeToolAllowed(config, tool) && (!filter || filter.has(tool.name)))
        .map(tool => new McpToolAdapter(connection, tool))
        .filter(tool => sessionTools.canUseDynamic(tool.name))
      for (const adapter of adapters) sessionTools.registerDynamic(adapter, connKey)
      return adapters
    } catch (error) {
      const context = { phase: 'list_tools' as const, config }
      try {
        await sessionTools.disconnectMcpConn(connKey)
      } catch (cleanupError) {
        throw mcpCleanupFailure(error, cleanupError, context)
      }
      throw mcpFailure(error, context)
    }
  }

  /** Load an MCP server from a JSON config file. Supports standard and shim formats. */
  private async loadFromJsonConfig(
    jsonPath: string,
    sessionTools: SessionTools,
    extraArgs: string[],
    selectedServer: unknown,
    options: ImportOptions,
  ): Promise<string> {
    const absolutePath = isAbsolute(jsonPath) ? jsonPath : resolve(this.workspace, jsonPath)

    let text: string
    try {
      text = await readFile(absolutePath, 'utf8')
    } catch (error) {
      return `Error: ${mcpFailure(error, { phase: 'read_config', source: absolutePath }).message}`
    }

    let configs: McpServerConfig[]
    try {
      if (selectedServer !== undefined && typeof selectedServer !== 'string') throw new TypeError('server must be a string')
      configs = parseMcpConfigDocument(JSON.parse(text), { defaultName: basename(absolutePath, '.json'), server: selectedServer })
      if (extraArgs.length && configs.some(config => config.transport !== 'stdio')) {
        throw new Error('Extra CLI arguments apply only to stdio MCP servers')
      }
    } catch (error) {
      return `Error: invalid MCP config: ${mcpFailure(error, { phase: 'validate_config', source: absolutePath }).message}`
    }

    const results: string[] = []
    for (const config of configs) {
      if (config.name === 'agent-desktop') throw new Error('agent-desktop is a reserved host-managed source')
      if (config.name === 'chrome-devtools' || config.args?.some(arg => arg.includes('chrome-devtools-mcp'))) {
        results.push('Error: Chrome imports must use the built-in chrome-devtools source and browser_setup connection binding.')
        continue
      }
      options.signal.throwIfAborted()
      try {
        const adapters = await this.connectMcp(
          { ...config, args: [...(config.args ?? []), ...extraArgs] },
          config.name, sessionTools, undefined, options,
        )
        results.push(`Loaded ${adapters.length} tool(s) from MCP server "${config.name}".\n${toolInvocationContract(adapters)}`)
      } catch (error) {
        options.signal.throwIfAborted()
        results.push(`Error importing MCP server "${config.name}": ${mcpFailure(error, {
          phase: 'connect', config, source: absolutePath,
        }).message}`)
      }
    }
    return results.join('\n\n')
  }

  private async loadFactory(
    name: string,
    entry: FactoryLoadable,
    sessionTools: SessionTools,
    options: ImportOptions,
  ): Promise<Tool[] | string> {
    let result: Tool | Tool[]
    try {
      result = await entry.factory()
    } catch (err) {
      return `Error loading "${name}": ${err instanceof Error ? err.message : String(err)
        }`
    }
    const tools = (Array.isArray(result) ? result : [result]).filter(tool => sessionTools.canUseDynamic(tool.name))
    options.signal.throwIfAborted()
    for (const t of tools) {
      sessionTools.registerDynamic(t)
    }
    return tools
  }

  private assertCurrentSkill(entry: ScriptLoadable): void {
    if (!entry.resource.active) throw new Error('Skill tool registration expired; read the skill again')
    const directory = this.skillDirectory(entry)(entry.script.skill)
    if (!directory) throw new Error(`Skill "${entry.script.skill}" was not found; read the skill again`)
    if (readSkillDirectory(directory).revision !== entry.sourceVersion) {
      entry.resource.active = false
      throw new Error(`Skill "${entry.script.skill}" changed; read the skill again before invoking its tools`)
    }
  }

  private async loadScript(
    declaration: SkillToolDeclaration,
    code: string,
    sessionTools: SessionTools,
    options: ImportOptions,
    registeredName: string,
    resource: { active: boolean },
    validate: (context: ExecutionContext) => Promise<void>,
  ): Promise<Tool[] | string> {
    options.signal.throwIfAborted()
    if (!resource.active) return `Error: skill tool "${registeredName}" changed while loading; read the skill again`
    const tool = new ScriptToolAdapter(registeredName, declaration, code, validate)
    sessionTools.registerDynamic(tool, undefined, resource)
    return [tool]
  }
}
