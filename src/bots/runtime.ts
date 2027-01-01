import { ZodError } from 'zod'
import { BotHostScopeSchema, type BotHostScope, type BotHostCapability } from './host-contract.ts'
import { DISCORD_READ_OPERATIONS, feishuHistoryArguments, feishuMessageArguments, type ChannelOperationRequest, type ChannelOperationContext } from '../channels/operations.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, readdirSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { assertPrivateFileBoundary } from '../utils/private-document.ts'
import { BotDeployments, type BotDeployment, type BotDeploymentSnapshot } from './deployments.ts'
import { bindingSubscribed, subscribedBindings, botInferenceSettings, botReadResources, parseBot, parseBotPackage, type BotDefinition } from './sdk.ts'
import { botInputListeners } from './input.ts'
import type { InputListener, InputQuery } from '../input/router.ts'
import { BotInputIndex } from './input-index.ts'
import { executeBotTool, inspectBotEntry, type DiscoveredBotEntry } from './tool-runtime.ts'
import { BotSensitiveCache } from './sensitive.ts'
import { parseAgentFile } from '../agent/types/parse.ts'
import { conversationBindingKey, type ResolvedConversationPolicy } from './contracts.ts'
import type { ChannelAddress } from '../bus/events.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { botFetch, type BotFetchTransport } from './fetch.ts'
import type { IntegrationAgent, DiscordBinding } from '../channels/integration-contract.ts'
import type { Tools } from '../tools/registry.ts'
import { toolResultText } from '../tools/tool.ts'
import { expandToolSets } from '../tools/toolset.ts'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const agentName = (id:string) => `bot_${id.slice(0,40)}_${digest(id).slice(0,16)}`
/** The deterministic published Service Agent identity; inspecting it grants no policy. */
export { agentName as publishedBotAgentName }
export const publishedBotIntegrationId = (id: string) => { const h = digest(['bot', id]); return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}` }

// Project startup can overlap. Share only warmup permits, never entries or VM state.
const warmupLimit = 3
let availableWarmups = warmupLimit
const warmupWaiters = new Set<(granted: boolean) => void>()

async function acquireWarmup(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  if (availableWarmups > 0) {
    availableWarmups--
    return true
  }
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const cancel = () => { if (warmupWaiters.delete(resolve)) resolve(false) }
  warmupWaiters.add(resolve)
  signal?.addEventListener('abort', cancel, { once: true })
  try { return await promise } finally { signal?.removeEventListener('abort', cancel) }
}

function releaseWarmup(): void {
  const next = warmupWaiters.values().next().value
  if (!next) { availableWarmups++; return }
  warmupWaiters.delete(next)
  next(true)
}

function activationVersion(deployments: BotDeployment[]): string {
  return JSON.stringify(deployments.map(({ id, revision, generation }) => [id, revision, generation]))
}

/** Directory-backed BOT policy adapter. No source or release snapshots are persisted in policy JSON. */
export class DirectoryBots {
  constructor(readonly deployments: BotDeployments, private readonly fetchTransport: BotFetchTransport = botFetch) {}
  readonly sensitiveCache = new BotSensitiveCache()
  private disposed = false
  disposeSensitiveCache(): void { this.disposed = true; this.sensitiveCache.close() }
  private resolveSecret?: (ref: string) => Promise<string | undefined>
  private credentialEpoch?: () => Promise<string>
  setSecretResolver(resolve: (ref: string) => Promise<string | undefined>, epoch: () => Promise<string>): void {
    this.resolveSecret = resolve; this.credentialEpoch = epoch
  }
  /** Project base tool registry exposed to BOT tool code via ctx.tools.* without extra config switches. */
  private agentToolsRegistry?: Tools
  setAgentTools(tools: Tools): void { this.agentToolsRegistry = tools }
  /** Cache of discovered entry exports keyed by deployment SHA-256 revision. */
  private readonly entryCache = new Map<string, DiscoveredBotEntry>()
  /** Inspect and cache a BOT's entry module exports (defineTool / defineToolSet) for its revision. */
  async discoverEntry(botId: string, signal?: AbortSignal): Promise<DiscoveredBotEntry | undefined> {
    const current = this.deployments.read(botId)
    if (!current) return undefined
    const bot = this.parsedDefinition(current)
    if (!bot.entry) return undefined
    const cached = this.entryCache.get(current.deployment.revision)
    if (cached) return cached
    const discovered = await inspectBotEntry(current.files, bot.entry, signal)
    this.entryCache.set(current.deployment.revision, discovered)
    return discovered
  }
  /** Register pre-inspected entry metadata (e.g. during reload/validation). */
  cacheEntry(revision: string, entry: DiscoveredBotEntry): void {
    this.entryCache.set(revision, entry)
  }
  discoveredEntry(revision: string): DiscoveredBotEntry | undefined {
    return this.entryCache.get(revision)
  }
  /** Warm entry discovery cache for all currently deployed BOTs with an entry module (e.g. on startup). */
  async discoverAllEntries(signal?: AbortSignal): Promise<void> {
    const ids = this.definitions().filter(({ bot }) => bot.entry).map(({ bot }) => bot.id)
    let cursor = 0
    const worker = async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++]!
        if (!await acquireWarmup(signal)) return
        try {
          if (signal?.aborted) return
          await this.discoverEntry(id, signal)
        } catch (error) {
          if (signal?.aborted) return
          console.warn(`[bot:${id}] Entry discovery failed during warmup:`, error instanceof Error ? error.message : String(error))
        } finally {
          releaseWarmup()
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(ids.length, warmupLimit) }, worker))
  }
  private execution = (_id: string) => ({ enabled: true, generation: '' })
  setExecutionPolicy(policy: (id: string) => { enabled: boolean; generation: string }): void { this.execution = policy }
  executionState(id: string) { return this.execution(id) }
  assertExecution(id: string): void { if (!this.execution(id).enabled) throw new Error('BOT execution is paused by its Workflow reference') }

  private hostOperation?: (scope: BotHostScope, operation: BotHostCapability, input: Record<string, unknown>, context: ExecutionContext) => Promise<unknown>
  setHostOperations(call: NonNullable<DirectoryBots['hostOperation']>): void { this.hostOperation = call }
  /** Persisted wake identities grant nothing: every dispatch/callback revalidates the live package and binding. */
  assertHostScope(scope: BotHostScope, operation: BotHostCapability): void {
    BotHostScopeSchema.parse(scope)
    if (scope.projectId !== this.deployments.projectId || scope.address.projectId !== scope.projectId) throw new Error('BOT Project mismatch.')
    this.assertExecution(scope.botId)
    const current = this.readDefinitions().find(({ bot }) => bot.id === scope.botId)
    if (!current || current.deployment.revision !== scope.revision) throw new Error('BOT host capability is unavailable or deployment changed.')
    const binding = current.bot.bindings.find(binding => (binding.platform === 'discord' ? binding.id : conversationBindingKey(binding)) === scope.bindingKey)
    if (!binding || !binding.enabled || !bindingSubscribed(current.bot, binding) || binding.platform !== scope.address.platform || binding.botInstanceId !== scope.address.botInstanceId) throw new Error('BOT binding is unavailable.')
    if (binding.platform !== 'discord' && binding.conversationId !== scope.address.conversationId) throw new Error('BOT conversation mismatch.')
  }
  private channelOperation?: (request:Extract<ChannelOperationRequest,{name:`feishu_${string}`}>,context:ChannelOperationContext)=>Promise<unknown>
  setFeishuOperations(call:(request:Extract<ChannelOperationRequest,{name:`feishu_${string}`}>,context:ChannelOperationContext)=>Promise<unknown>):void {this.channelOperation=call}
  private readonly invalidDeployments = new Map<string, { revision: string; reason: string }>()
  /** Quarantined deployments are visible for diagnosis, but never provide policy or tools. */
  diagnostics() {
    return [...this.invalidDeployments].map(([id, diagnostic]) => ({ id, ...diagnostic }))
  }
  /** Pure status projection. Unlike definitions(), this neither updates quarantine
   * bookkeeping nor logs, and a bad sibling cannot abort an object's inspection.
   * It grants no policy: live routing still performs its normal strict reads.
   */
  inspect(id: string): {
    id: string; state: 'valid' | 'quarantined' | 'unavailable'; loaded: boolean
    deployment?: BotDeployment; bot?: BotDefinition; format?: ReturnType<typeof parseBotPackage>['format']
    error?: string; listeners?: ReturnType<typeof botInputListeners>
  } | undefined {
    const current = this.deployments.inspect(id)
    if (current.error) return { id, state: 'unavailable' as const, loaded: false, error: current.error }
    if (!current.value) return undefined
    const { deployment, files } = current.value
    try {
      const { bot, format } = parseBotPackage(files)
      if (bot.id !== id) return { id, deployment, state: 'quarantined' as const, loaded: false, error: 'identity-mismatch' as const }
      return { id, deployment, bot, format, state: 'valid' as const, error: undefined, loaded: true, listeners: this.execution(bot.id).enabled ? botInputListeners(bot) : [] }
    } catch {
      return { id, deployment, state: 'quarantined' as const, loaded: false, error: 'invalid-package' as const }
    }
  }
  // Cache only pure parsing of verified bytes, never source files, activation
  // metadata, Workflow state or resolved grants. Keep one revision per live id.
  private readonly parsed = new Map<string, { revision: string; bot: BotDefinition }>()
  private parsedDefinition({ deployment: { id, revision }, files }: BotDeploymentSnapshot) {
    const cached = this.parsed.get(id)
    if (cached?.revision === revision) return cached.bot
    this.parsed.delete(id)
    const bot = parseBot(files)
    if (bot.id === id) this.parsed.set(id, { revision, bot })
    return bot
  }
  /** Callers may mutate nested bindings. Never expose a cached definition. */
  definitions() {
    return this.readDefinitions().map(item => ({ ...item, bot: structuredClone(item.bot) }))
  }
  private readDefinitions(snapshots = this.deployments.snapshots()) {
    const candidates: (BotDeploymentSnapshot & { bot: BotDefinition })[] = []
    const live = new Set<string>()
    for (const current of snapshots) {
      const { deployment } = current
      live.add(deployment.id)
      if (this.invalidDeployments.get(deployment.id)?.revision === deployment.revision) continue
      let reason = 'BOT package validation failed.'
      try {
        const bot = this.parsedDefinition(current)
        reason = 'BOT deployment identity mismatch.'
        if (bot.id !== deployment.id) throw new Error(reason)
        candidates.push({ ...current, bot })
        this.invalidDeployments.delete(deployment.id)
      } catch (error) {
        if (error instanceof ZodError) {
          reason = error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ').slice(0,4096)
        }
        this.invalidDeployments.set(deployment.id, { revision: deployment.revision, reason })
        console.error(`[bot:${deployment.id}] Deployment quarantined in Project ${this.deployments.projectId} (${deployment.revision}): ${reason} Correct and redeploy the package; no bindings or tools from this deployment will run.`)
      }
    }
    for (const id of this.invalidDeployments.keys()) if (!live.has(id)) this.invalidDeployments.delete(id)
    for (const id of this.parsed.keys()) if (!live.has(id)) this.parsed.delete(id)
    return candidates
  }
  inputListeners() { return this.readDefinitions().filter(({bot}) => this.execution(bot.id).enabled).flatMap(({bot}) => botInputListeners(bot)) }
  private inputIndex?: { version: string; index: BotInputIndex }
  inputCandidates(route: InputQuery): readonly InputListener[] {
    // On a hit, list() verifies the bytes but releases each package immediately.
    // Only a cold or invalidated index needs the complete batch of source files.
    const previous = this.inputIndex && activationVersion(this.deployments.list())
    if (!this.inputIndex || previous !== this.inputIndex.version) {
      const snapshots = this.deployments.snapshots()
      const version = activationVersion(snapshots.map(item => item.deployment))
      if (previous !== undefined && previous !== version) throw new Error('BOT deployment changed while indexing inputs.')
      const listeners = this.readDefinitions(snapshots).flatMap(({ bot }) => botInputListeners(bot))
      this.inputIndex = { version, index: new BotInputIndex(listeners) }
    }
    return this.inputIndex.index.candidates(route, id => this.execution(id).enabled)
  }
  definition(id: string) {
    const match = this.readDefinitions().find(({ bot }) => bot.id === id)
    return match && structuredClone(match.bot)
  }
  /** One read-only inventory, not an execution policy. Index even disabled
   * assignments so competing owners can never produce a usable default. */
  inventoryInference() {
    const defaults = new Map<string, ReturnType<typeof botInferenceSettings> | string | null>()
    for (const { bot } of this.definitions()) {
      const subscribed = new Set(subscribedBindings(bot))
      const enabled = this.execution(bot.id).enabled
      const settings = bot.mode === 'personal' ? bot.agent : botInferenceSettings(bot)
      for (const binding of bot.bindings) {
        if (binding.platform === 'discord') continue
        const key = conversationBindingKey(binding)
        const available = enabled && binding.enabled && !defaults.has(key) && subscribed.has(binding)
          && (binding.platform !== 'wechat' || bot.mode === 'personal')
        defaults.set(key, available ? settings ?? null : null)
      }
    }
    return defaults
  }
  /** Personal and Service share exact address ownership. */
  personalInbox(address: Pick<ChannelAddress, 'botInstanceId' | 'platform' | 'conversationId'>) {
    const definitions = this.readDefinitions()
    const key = conversationBindingKey(address)
    const owns = (binding: BotDefinition['bindings'][number]) => binding.platform !== 'discord' && conversationBindingKey(binding) === key
    const matches = definitions.flatMap(({ bot, deployment }) => bot.mode === 'personal' ? bot.bindings.filter(owns)
      .map(binding => ({ bot, binding, revision: deployment.revision, generation: `${deployment.generation ?? deployment.revision}:${this.execution(bot.id).generation}` })) : [])
    // Check competing owners against the same inventory, even for a disabled binding.
    if (matches.length > 1 || matches.length && definitions.some(({ bot }) => bot.mode === 'service' && bot.bindings.some(owns)))
      throw new Error('Conversation is owned by multiple BOT deployments.')
    const match = matches[0]
    return match && { ...structuredClone(match), enabled: match.binding.enabled && bindingSubscribed(match.bot, match.binding) && this.execution(match.bot.id).enabled }
  }
  isManaged(address: Pick<ChannelAddress, 'botInstanceId' | 'platform' | 'conversationId'>): boolean {
    const managed = this.readDefinitions().some(({bot}) => bot.bindings.some(binding => binding.platform === address.platform && binding.botInstanceId === address.botInstanceId))
    // Do not extract authority from unvalidated JSON. Conservatively retain
    // managed/denied semantics for unmatched addresses while quarantine exists.
    return managed || this.invalidDeployments.size > 0
  }
  resolve(address: Pick<ChannelAddress, 'botInstanceId' | 'platform' | 'conversationId'>): ResolvedConversationPolicy | undefined {
    const matches = this.definitions().filter(({ bot }) => bot.mode === 'service').flatMap(({ bot, deployment }) => bot.bindings.flatMap(binding => {
      if (binding.platform === 'discord' || conversationBindingKey(binding) !== conversationBindingKey(address)) return []
      // Receive configuration belongs to the BOT handler, not Session tool grants.
      const { tools, trigger: _trigger, wake: _wake, ...rawData } = binding
      const upper = bot.connectionPolicies?.[binding.botInstanceId]?.allowFrom
      const data = { ...rawData, ...(upper ? { allowFrom: binding.allowFrom ? binding.allowFrom.filter(id => upper.includes(id)) : upper } : {}) }
      const entry = this.entryCache.get(deployment.revision)
      const declaredAndDiscovered = [
        ...bot.tools,
        ...(entry?.tools ?? []).filter(discovered => !bot.tools.some(declared => declared.name === discovered.name)),
      ]
      const toolsetTools = bot.toolsets?.length ? expandToolSets(bot.toolsets) : []
      const customNames = declaredAndDiscovered.map(t => t.name)
      // Explicit `tools: []` stays strictly empty; omitted `tools` inherits toolsets + custom tools.
      const effectiveTools = tools === undefined
        ? [...new Set([...toolsetTools, ...customNames])]
        : tools.length === 0
          ? []
          : [...new Set([...toolsetTools, ...tools])]
      const agent = parseAgentFile(`---\n${stringify({
        ...botInferenceSettings(bot),
        ...(bot.toolsets?.length && effectiveTools.length > 0 ? { toolsets: bot.toolsets } : {}),
        name: agentName(bot.id),
        defaultMode: 'session',
        allowedTools: effectiveTools,
        allowedModules: [],
      })}---\n${bot.prompt}`, agentName(bot.id), this.deployments.runtimeDirectory(bot.id))
      const toolSets = entry ? [
        ...entry.toolsets,
        ...(entry.instruction ? [{ id: `bot:${bot.id}`, instruction: entry.instruction, tools: [] }] : []),
      ] : undefined
      return [{ runtimeOrigin: { kind: 'bot' as const, id: bot.id, revision: deployment.revision }, generation: `${deployment.generation ?? deployment.revision}:${this.execution(bot.id).generation}`, revision: deployment.revision, binding: { ...data, grants: [], readResources: botReadResources(bot), enabled: data.enabled && bindingSubscribed(bot, binding) && this.execution(bot.id).enabled, skills: [], agent: agentName(bot.id) }, agent,
        skillPrompts: bot.skills ?? [], tools: declaredAndDiscovered.filter(tool => effectiveTools.includes(tool.name)),
        ...(toolSets?.length ? { toolSets } : {}) }]
    }))
    if (matches.length > 1) throw new Error('Conversation is owned by multiple BOT deployments.')
    return matches[0]
  }
  /** Channel preflight must use the same deployed bindings as DirectoryBotService. */
  readonly serviceAssigned = (address: ChannelAddress): boolean => address.projectId === this.deployments.projectId && !!this.resolve(address)?.binding.enabled
  discord(candidates = this.definitions()): { agents: IntegrationAgent[]; bindings: DiscordBinding[] } {
    const agents: IntegrationAgent[] = [], bindings: DiscordBinding[] = []
    for (const {bot,deployment} of candidates) {
      const selected = bot.bindings.filter(binding => binding.platform === 'discord')
      if (!selected.length) continue
      const id = publishedBotIntegrationId(bot.id)
      const entry = this.entryCache.get(deployment.revision)
      const toolsetTools = bot.toolsets?.length ? expandToolSets(bot.toolsets) : []
      const customNames = [
        ...bot.tools.map(t => t.name),
        ...(entry?.tools ?? []).filter(d => !bot.tools.some(t => t.name === d.name)).map(t => t.name),
      ]
      const resolveBindingTools = (binding: typeof selected[number]): string[] => {
        if (binding.observation) return []
        if (binding.tools === undefined) return [...new Set([...toolsetTools, ...customNames])]
        if (binding.tools.length === 0) return []
        return [...new Set([...toolsetTools, ...binding.tools])]
      }
      const resolvedPerBinding = selected.map(binding => ({ binding, tools: resolveBindingTools(binding) }))
      const tools = [...new Set(resolvedPerBinding.flatMap(item => item.tools))]
      const entryPromptParts: string[] = []
      if (entry?.instruction?.trim()) entryPromptParts.push(entry.instruction.trim())
      for (const ts of entry?.toolsets ?? []) {
        const lines: string[] = []
        if (ts.instruction?.trim()) lines.push(ts.instruction.trim())
        for (const t of ts.tools) {
          if (t.guidance?.trim()) lines.push(`- \`${t.name}\`: ${t.guidance.trim()}`)
        }
        if (lines.length) entryPromptParts.push(lines.join('\n\n'))
      }
      const promptBody = entryPromptParts.length ? `${bot.prompt}\n\n${entryPromptParts.join('\n\n')}` : bot.prompt
      agents.push({ id,name:agentName(bot.id),displayName:bot.id,markdown:`---\n${stringify({...botInferenceSettings(bot),...(bot.toolsets?.length ? { toolsets: bot.toolsets } : {}),name:agentName(bot.id),defaultMode:'session',allowedTools:tools})}---\n${promptBody}`,
        execution:'restricted',tools,readDomains:bot.readDomains ?? [],readResources:botReadResources(bot),discordHistory:bot.discordHistory,skills:bot.skills ?? [],
        version:deployment.revision,publishedAt:new Date(0).toISOString() })
      for (const { binding, tools: effectiveTools } of resolvedPerBinding) {
        const {platform: _platform, tools: _rawTools, wake: _wake, ...data} = binding
        const upper = bot.connectionPolicies?.[binding.botInstanceId]?.allowFrom
        bindings.push({...data,tools:effectiveTools,discordHistory:data.discordHistory ?? bot.discordHistory,grants:[],readResources:botReadResources(bot),...(upper ? { allowFrom: data.allowFrom ? data.allowFrom.filter(id => upper.includes(id)) : upper } : {}),enabled:data.enabled && bindingSubscribed(bot,binding) && this.execution(bot.id).enabled,agentId:id,epochRevision:parseInt((deployment.generation ? digest([deployment.generation, this.execution(bot.id).generation]) : digest([deployment.revision, this.execution(bot.id).generation])).slice(0,12),16)})
      }
    }
    if (new Set(bindings.map(binding => binding.id)).size !== bindings.length || new Set(bindings.map(binding => JSON.stringify([binding.botInstanceId,binding.target]))).size !== bindings.length) throw new Error('Discord conversation is owned by multiple BOT deployments.')
    return {agents,bindings}
  }
  customTools(name: string) {
    const item = this.definitions().find(({ bot }) => agentName(bot.id) === name)
    if (!item) return []
    const entry = this.entryCache.get(item.deployment.revision)
    return [
      ...item.bot.tools,
      ...(entry?.tools ?? []).filter(discovered => !item.bot.tools.some(declared => declared.name === discovered.name)),
    ]
  }
  async execute(botId: string, revision: string, allowedTools: readonly string[], name: string, args: Record<string,unknown>, context: ExecutionContext, bindingId?:string, authorize?: (signal:AbortSignal)=>Promise<void>, discordRead?: (operation: typeof DISCORD_READ_OPERATIONS[number], input: Record<string,unknown>, signal: AbortSignal, bytes: boolean) => Promise<unknown>) {
    const identity=this.definitions().find(({bot})=>bot.id===botId || agentName(bot.id)===botId)
    if(identity)botId=identity.bot.id
    const current = this.deployments.read(botId)
    if (!current || current.deployment.revision !== revision) throw new Error('BOT deployment changed.')
    const bot = this.parsedDefinition(current)
    const check = () => {
      if (this.disposed) throw new Error('BOT runtime stopped.')
      context.signal.throwIfAborted()
      if (this.deployments.read(botId)?.deployment.revision !== revision) throw new Error('BOT deployment changed.')
    }
    // Storage is per BOT and binding; scripts never receive a host path or filesystem API.
    const scope = digest([context.channelAddress?.botInstanceId,context.channelAddress?.conversationId,context.sessionId])
    const directory = join(this.deployments.dataDirectory(botId),'storage',scope)
    const storage = async (operation:'get'|'set'|'delete', input:Record<string,unknown>) => {
      check()
      if (typeof input.key !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.key)) throw new Error('Invalid storage key.')
      const file = join(directory,`${input.key}.json`)
      assertPrivateFileBoundary(file)
      if(existsSync(file) && lstatSync(file).size > 256_000)throw new Error('Stored value exceeds limit.')
      const data = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : null
      if (operation === 'get') return data
      if(operation === 'delete'){if(existsSync(file))unlinkSync(file);return {ok:true}}
      mkdirSync(directory,{recursive:true,mode:0o700})
      const value = input.value
      const text = JSON.stringify(value)
      if (text === undefined || Buffer.byteLength(text) > 256_000) throw new Error('Storage value exceeds limit.')
      const entries=readdirSync(directory).filter(name=>name.endsWith('.json'))
      if(!existsSync(file) && entries.length>=256)throw new Error('BOT storage key quota exceeded.')
      const total=entries.reduce((bytes,name)=>{const entry=join(directory,name);assertPrivateFileBoundary(entry);return bytes+lstatSync(entry).size},0)
      if(total-(existsSync(file)?lstatSync(file).size:0)+Buffer.byteLength(text)>8*1024*1024)throw new Error('BOT storage byte quota exceeded.')
      const temporary = `${file}.tmp`
      assertPrivateFileBoundary(temporary)
      writeFileSync(temporary,text,{mode:0o600}); renameSync(temporary,file)
      return {ok:true}
    }
    const address = context.channelAddress
    const sdkBinding = bot.bindings.find(binding => binding.platform === 'discord' ? binding.id === bindingId : address && conversationBindingKey(binding) === conversationBindingKey(address))
    const sdkAllowed = !!sdkBinding && sdkBinding.enabled && bindingSubscribed(bot, sdkBinding)
      && context.projectId === this.deployments.projectId && address?.projectId === this.deployments.projectId
      && sdkBinding.platform === address.platform && sdkBinding.botInstanceId === address.botInstanceId
      && (sdkBinding.platform !== 'discord' || !!authorize)
    const entry = this.entryCache.get(revision) ?? (bot.entry ? await this.discoverEntry(botId, context.signal) : undefined)
    const discovered = entry?.tools.find(item => item.name === name)
    const baseAgentTools = this.agentToolsRegistry
    const customNames = new Set([...bot.tools.map(t => t.name), ...(entry?.tools.map(t => t.name) ?? [])])
    const agentTools = baseAgentTools ? {
      names: baseAgentTools.names().filter(toolName => !customNames.has(toolName)),
      call: async (toolName: string, input: Record<string, unknown>, signal: AbortSignal) => {
        check()
        if (customNames.has(toolName)) throw new Error('BOT custom tools cannot recursively invoke custom BOT tools via ctx.tools.')
        const nested: ExecutionContext = {
          ...context,
          signal: AbortSignal.any([context.signal, signal]),
          toolCallId: randomUUID(),
          toolCallName: toolName,
          scriptInvocation: true,
        }
        const raw = await baseAgentTools.execute(toolName, input, nested)
        check()
        const text = toolResultText(raw)
        try { return JSON.parse(text) } catch { return text }
      },
    } : undefined
    const result = await executeBotTool({files:current.files,tool:name,args,signal:context.signal,allowedTools,
      ...(discovered ? { target: discovered } : {}),
      ...(agentTools ? { agentTools } : {}),
      ...(sdkAllowed && this.resolveSecret && this.credentialEpoch ? { sensitive: {
        projectId: this.deployments.projectId, botId, revision,
        bindingKey: sdkBinding.platform === 'discord' ? sdkBinding.id : conversationBindingKey(sdkBinding),
        cache: this.sensitiveCache, resolveSecret: this.resolveSecret, credentialEpoch: this.credentialEpoch,
      } } : {}),
      fetch:this.fetchTransport,
      authorize:async(_request,signal) => {check();if (!sdkAllowed) throw new Error('SDK binding/Project scope denied');this.assertExecution(botId);await authorize?.(signal);check()},storage,
      host: async (operation, input, signal) => {
        check()
        const address = context.channelAddress
        const binding = bot.bindings.find(binding => binding.platform === 'discord' ? binding.id === bindingId : address && conversationBindingKey(binding) === conversationBindingKey(address))
        if (!binding || !address || !this.hostOperation) throw new Error('BOT host operation unavailable.')
        const scope = BotHostScopeSchema.parse({ projectId: this.deployments.projectId, botId, revision,
          bindingKey: binding.platform === 'discord' ? binding.id : conversationBindingKey(binding), sessionId: context.sessionId, address })
        this.assertHostScope(scope, operation)
        await authorize?.(signal)
        const result = await this.hostOperation(scope, operation, input, { ...context, signal })
        check(); this.assertHostScope(scope, operation)
        return result
      },
      channel:async (operation,input,signal) => {
        check()
        const bytes = operation === 'discord_attachment_bytes'
        if (bytes) {
          if (!sdkAllowed || sdkBinding?.platform !== 'discord') throw new Error('SDK attachment binding scope denied')
          operation = 'discord_attachment_download'
        }
        if (!sdkAllowed) throw new Error('SDK channel binding scope denied')
        if (context.channelAddress?.platform === 'feishu' && this.channelOperation) {
          if(operation === 'feishu_history')return this.channelOperation({name:operation,args:feishuHistoryArguments.parse(input)},context)
          if(operation === 'feishu_message_get')return this.channelOperation({name:operation,args:feishuMessageArguments.parse(input)},context)
        }
        const discordOperation = DISCORD_READ_OPERATIONS.find(name => name === operation)
        if (sdkBinding?.platform !== 'discord' || !discordRead || !discordOperation) throw new Error('Unsupported controlled channel operation.')
        return discordRead(discordOperation,input,signal,bytes)
      },
      log:async (level,message) => { check(); console[level](`[bot:${botId}] ${message.slice(0,4096)}`) },
    })
    check(); return result
  }
}

export { DirectoryBotService } from './conversation-policy.ts'
