import { ZodError } from 'zod'
import { assertBotManagementAccess } from './access.ts'
import { BotHostScopeSchema, type BotHostScope, type BotHostCapability } from './host-contract.ts'
import { DISCORD_READ_OPERATIONS, feishuHistoryArguments, feishuMessageArguments, type ChannelOperationRequest, type ChannelOperationContext } from '../channels/operations.ts'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, readdirSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { assertPrivateFileBoundary } from '../utils/private-document.ts'
import { BotDeployments, type BotDeployment } from './deployments.ts'
import { bindingSubscribed, botInferenceSettings, botReadResources, parseBot, parseBotPackage, type BotDefinition } from './sdk.ts'
import { botInputListeners } from './input.ts'
import { executeBotTool } from './tool-runtime.ts'
import { BotSensitiveCache } from './sensitive.ts'
import { parseAgentFile } from '../agent/types/parse.ts'
import { conversationBindingKey, type ResolvedConversationPolicy } from './contracts.ts'
import type { ChannelAddress } from '../bus/events.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { CapabilityBroker } from '../execution/grants.ts'
import type { IntegrationAgent, DiscordBinding } from '../channels/integration-contract.ts'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const agentName = (id:string) => `bot_${id.slice(0,40)}_${digest(id).slice(0,16)}`
/** The deterministic published Service Agent identity; inspecting it grants no policy. */
export { agentName as publishedBotAgentName }
export const publishedBotIntegrationId = (id: string) => { const h = digest(['bot', id]); return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}` }

/** Directory-backed BOT policy adapter. No source or release snapshots are persisted in policy JSON. */
export class DirectoryBots {
  constructor(readonly deployments: BotDeployments, private broker?: CapabilityBroker) {}
  setBroker(broker: CapabilityBroker): void { this.broker = broker }
  readonly sensitiveCache = new BotSensitiveCache()
  private disposed = false
  disposeSensitiveCache(): void { this.disposed = true; this.sensitiveCache.close() }
  private resolveSecret?: (ref: string) => Promise<string | undefined>
  private credentialVersion?: (ref: string) => Promise<string | undefined>
  setSecretResolver(resolve: (ref: string) => Promise<string | undefined>, version: (ref: string) => Promise<string | undefined>): void {
    this.resolveSecret = resolve; this.credentialVersion = version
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
    const current = this.definitions().find(({ bot }) => bot.id === scope.botId)
    if (!current || current.deployment.revision !== scope.revision || !current.bot.hostCapabilities?.includes(operation)) throw new Error('BOT host capability is unavailable or deployment changed.')
    const binding = current.bot.bindings.find(binding => (binding.platform === 'discord' ? binding.id : conversationBindingKey(binding)) === scope.bindingKey)
    if (!binding || !binding.enabled || !bindingSubscribed(current.bot, binding) || binding.platform !== scope.address.platform || binding.botInstanceId !== scope.address.botInstanceId) throw new Error('BOT binding is unavailable.')
    if (binding.platform !== 'discord' && binding.conversationId !== scope.address.conversationId) throw new Error('BOT conversation mismatch.')
  }
  private channelOperation?: (request:ChannelOperationRequest,context:ChannelOperationContext)=>Promise<unknown>
  setChannelOperations(call:(request:ChannelOperationRequest,context:ChannelOperationContext)=>Promise<unknown>):void {this.channelOperation=call}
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
  definitions() {
    // Store enumeration/ownership failures remain fatal: do not bypass storage boundaries.
    const deployments = this.deployments.list()
    const candidates: { bot: BotDefinition; files: Record<string, string>; deployment: typeof deployments[number] }[] = []
    for (const deployment of deployments) {
      // A second read can race enumeration; storage failures must remain fatal.
      const current = this.deployments.read(deployment.id)
      if (!current) throw new Error('BOT deployment disappeared.')
      let reason = 'BOT package validation failed.'
      try {
        const bot = parseBot(current.files)
        reason = 'BOT deployment identity mismatch.'
        if (bot.id !== deployment.id) throw new Error(reason)
        candidates.push({ bot, files: current.files, deployment: current.deployment })
        this.invalidDeployments.delete(deployment.id)
      } catch (error) {
        if (error instanceof ZodError) {
          reason = error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ').slice(0,4096)
        }
        const previous = this.invalidDeployments.get(deployment.id)
        this.invalidDeployments.set(deployment.id, { revision: deployment.revision, reason })
        if (previous?.revision !== deployment.revision || previous.reason !== reason) {
          console.error(`[bot:${deployment.id}] Deployment quarantined in Project ${this.deployments.projectId} (${deployment.revision}): ${reason} Correct and redeploy the package; no bindings or tools from this deployment will run.`)
        }
      }
    }
    for (const id of this.invalidDeployments.keys()) {
      if (!deployments.some(deployment => deployment.id === id)) this.invalidDeployments.delete(id)
    }
    return candidates
  }
  inputListeners() { return this.definitions().filter(({bot}) => this.execution(bot.id).enabled).flatMap(({bot}) => botInputListeners(bot)) }
  definition(id: string) { return this.definitions().find(({bot}) => bot.id === id)?.bot }
  /** Personal and Service share exact address ownership. */
  personalInbox(address: Pick<ChannelAddress, 'botInstanceId' | 'platform' | 'conversationId'>) {
    const matches = this.definitions().flatMap(({ bot, deployment }) => bot.mode === 'personal' ? bot.bindings
      .filter(binding => binding.platform !== 'discord' && conversationBindingKey(binding) === conversationBindingKey(address))
      .map(binding => ({ bot, binding, generation: `${deployment.generation ?? deployment.revision}:${this.execution(bot.id).generation}` })) : [])
    if (matches.length > 1 || matches.length && this.resolve(address)) throw new Error('Conversation is owned by multiple BOT deployments.')
    const match = matches[0]
    return match && { ...match, enabled: match.binding.enabled && bindingSubscribed(match.bot, match.binding) && this.execution(match.bot.id).enabled }
  }
  isManaged(address: Pick<ChannelAddress, 'botInstanceId' | 'platform' | 'conversationId'>): boolean {
    const managed = this.definitions().some(({bot}) => bot.bindings.some(binding => binding.platform === address.platform && binding.botInstanceId === address.botInstanceId))
    // Do not extract authority from unvalidated JSON. Conservatively retain
    // managed/denied semantics for unmatched addresses while quarantine exists.
    return managed || this.invalidDeployments.size > 0
  }
  resolve(address: Pick<ChannelAddress, 'botInstanceId' | 'platform' | 'conversationId'>): ResolvedConversationPolicy | undefined {
    const matches = this.definitions().filter(({ bot }) => bot.mode === 'service').flatMap(({ bot, deployment }) => bot.bindings.flatMap(binding => {
      if (binding.platform === 'discord' || conversationBindingKey(binding) !== conversationBindingKey(address)) return []
      // Receive configuration belongs to the BOT handler, not Session tool grants.
      const { tools, trigger: _trigger, sdkCapabilities: _sdkCapabilities, ...rawData } = binding
      const upper = bot.connectionPolicies?.[binding.botInstanceId]?.allowFrom
      const data = { ...rawData, ...(upper ? { allowFrom: binding.allowFrom ? binding.allowFrom.filter(id => upper.includes(id)) : upper } : {}) }
      const agent = parseAgentFile(`---\n${stringify({...botInferenceSettings(bot),name:agentName(bot.id), defaultMode:'session', allowedTools:tools, allowedModules:bot.allowedModules})}---\n${bot.prompt}`, agentName(bot.id), this.deployments.runtimeDirectory(bot.id))
      return [{ runtimeOrigin: { kind: 'bot' as const, id: bot.id, revision: deployment.revision }, generation: `${deployment.generation ?? deployment.revision}:${this.execution(bot.id).generation}`, revision: deployment.revision, binding: { ...data, readResources: botReadResources(bot), enabled: data.enabled && bindingSubscribed(bot, binding) && this.execution(bot.id).enabled, skills: [], agent: agentName(bot.id) }, agent,
        skillPrompts: bot.skills ?? [], tools: bot.tools.filter(tool => tools.includes(tool.name)) }]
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
      const tools = [...new Set(selected.flatMap(binding => binding.tools))]
      agents.push({ id,name:agentName(bot.id),displayName:bot.id,markdown:`---\n${stringify({...botInferenceSettings(bot),name:agentName(bot.id),defaultMode:'session',allowedTools:tools})}---\n${bot.prompt}`,
        execution:'restricted',tools,readDomains:bot.readDomains ?? [],readResources:botReadResources(bot),discordHistory:bot.discordHistory,skills:bot.skills ?? [],
        version:deployment.revision,publishedAt:new Date(0).toISOString() })
      for (const binding of selected) {
        const {platform: _platform,sdkCapabilities: _sdkCapabilities,...data} = binding
        const upper = bot.connectionPolicies?.[binding.botInstanceId]?.allowFrom
        bindings.push({...data,readResources:botReadResources(bot),...(upper ? { allowFrom: data.allowFrom ? data.allowFrom.filter(id => upper.includes(id)) : upper } : {}),enabled:data.enabled && bindingSubscribed(bot,binding) && this.execution(bot.id).enabled,agentId:id,epochRevision:parseInt((deployment.generation ? digest([deployment.generation, this.execution(bot.id).generation]) : digest([deployment.revision, this.execution(bot.id).generation])).slice(0,12),16)})
      }
    }
    if (new Set(bindings.map(binding => binding.id)).size !== bindings.length || new Set(bindings.map(binding => JSON.stringify([binding.botInstanceId,binding.target]))).size !== bindings.length) throw new Error('Discord conversation is owned by multiple BOT deployments.')
    return {agents,bindings}
  }
  /** Owner diagnostic execution has no channel actor and cannot call channel,
   * storage or host operations. Never route it through a fabricated sender. */
  async runOwnerReadTool(id: string, revision: string, bindingKey: string, name: string, args: Record<string, unknown>, context: ExecutionContext, authorize: () => void) {
    const current = this.deployments.read(id)
    if (!current || current.deployment.revision !== revision) throw new Error('BOT deployment changed.')
    const bot = parseBot(current.files)
    const binding = bot.bindings.find(value => (value.platform === 'discord' ? value.id : conversationBindingKey(value)) === bindingKey)
    const tool = bot.tools.find(value => value.name === name)
    if (!binding || !tool || !binding.tools.includes(name)) throw new Error('Tool is not granted by the frozen binding')
    const generation = current.deployment.generation
    const executionGeneration = this.execution(id).generation
    const check = () => {
      context.signal.throwIfAborted()
      assertBotManagementAccess(this.deployments.projectId, context, () => authorize())
      if (this.disposed) throw new Error('BOT runtime stopped.')
      this.assertExecution(id)
      if (this.execution(id).generation !== executionGeneration) throw new Error('BOT execution epoch changed.')
      const live = this.deployments.read(id)?.deployment
      if (!live || live.revision !== revision || live.generation !== generation) throw new Error('BOT deployment changed.')
      if (context.projectId !== this.deployments.projectId || context.channelAddress) throw new Error('Owner runner Project/context mismatch')
    }
    check()
    return executeBotTool({files:current.files,tool:name,args,signal:context.signal,allowedTools:binding.tools,
      authorize:check,
      ...(binding.sdkCapabilities && this.resolveSecret && this.credentialVersion ? {sensitive:{
        projectId:this.deployments.projectId,botId:id,revision,bindingKey,
        capabilities:binding.sdkCapabilities,cache:this.sensitiveCache,resolveSecret:this.resolveSecret,credentialVersion:this.credentialVersion,
      }} : {}),
      sensitiveService: name => !!binding.grants.find(grant => grant.id === name.replace(/^@shadow\//,'') && grant.kind === 'http' && grant.sensitiveResponse),
      services:async(name,input,signal,sanitize) => {
        check()
        const module = `@shadow/${name.replace(/^@shadow\//,'')}`
        const grant = binding.grants.find(grant => `@shadow/${grant.id}` === module)
        if (!grant || grant.kind !== 'http' || !tool.imports.includes(module) || !this.broker) throw new Error('Owner read service denied')
        // Filter the actual broker grant, not merely a model-supplied method.
        const routes = grant.routes.filter(route => route.method === 'GET' || route.method === 'POST' && route.effect === 'read')
        if (!routes.length || Object.hasOwn(input,'idempotencyKey')) throw new Error('Owner read runner forbids writes and receipt keys')
        const result = await this.broker.execute({...grant,routes},input,{sessionId:context.sessionId,inputId:context.messageId,toolCallId:context.toolCallId ?? context.messageId,bindingKey,revision,signal,assertCurrent:check,sanitizeResponse:sanitize})
        check(); return result
      },
    })
  }
  customTools(name: string) { return this.definitions().find(({bot}) => agentName(bot.id) === name)?.bot.tools ?? [] }
  async execute(botId: string, revision: string, allowedTools: readonly string[], name: string, args: Record<string,unknown>, context: ExecutionContext, bindingId?:string, authorize?: (signal:AbortSignal)=>Promise<void>) {
    const identity=this.definitions().find(({bot})=>bot.id===botId || agentName(bot.id)===botId)
    if(identity)botId=identity.bot.id
    const current = this.deployments.read(botId)
    if (!current || current.deployment.revision !== revision) throw new Error('BOT deployment changed.')
    const bot = parseBot(current.files)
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
    const services = async (grantId:string,input:Record<string,unknown>, signal:AbortSignal, sanitize: (value: unknown) => unknown) => {
      check()
      const address = context.channelAddress
      const binding = bot.bindings.find(binding => binding.platform === 'discord' ? binding.id === bindingId : address && conversationBindingKey(binding) === conversationBindingKey(address))
      if (!binding) throw new Error('No service grant on this BOT binding.')
      const module = `@shadow/${grantId.replace(/^@shadow\//,'')}`
      if (!bot.tools.find(tool => tool.name === name)?.imports.includes(module)) throw new Error('Service is not declared by this tool.')
      const grant = (binding.grants ?? []).find(grant => `@shadow/${grant.id}` === module)
      if (!grant) throw new Error('Service is not granted to this BOT binding.')
      if (!this.broker) throw new Error('BOT service broker unavailable.')
      return this.broker.execute(grant,input,{sessionId:context.sessionId,inputId:context.messageId,toolCallId:context.toolCallId ?? context.messageId,bindingKey:binding.platform === 'discord' ? binding.id : conversationBindingKey(binding),revision,signal,assertCurrent:check,sanitizeResponse:sanitize})
    }
    const address = context.channelAddress
    const sdkBinding = bot.bindings.find(binding => binding.platform === 'discord' ? binding.id === bindingId : address && conversationBindingKey(binding) === conversationBindingKey(address))
    const sdkAllowed = !!sdkBinding && sdkBinding.enabled && bindingSubscribed(bot, sdkBinding) && sdkBinding.tools.includes(name)
      && context.projectId === this.deployments.projectId && address?.projectId === this.deployments.projectId
      && sdkBinding.platform === address.platform && sdkBinding.botInstanceId === address.botInstanceId
      && (sdkBinding.platform !== 'discord' || !!authorize)
    const result = await executeBotTool({files:current.files,tool:name,args,signal:context.signal,allowedTools,
      ...(sdkAllowed && sdkBinding.sdkCapabilities && this.resolveSecret && this.credentialVersion ? { sensitive: {
        projectId: this.deployments.projectId, botId, revision,
        bindingKey: sdkBinding.platform === 'discord' ? sdkBinding.id : conversationBindingKey(sdkBinding),
        capabilities: sdkBinding.sdkCapabilities, cache: this.sensitiveCache, resolveSecret: this.resolveSecret, credentialVersion: this.credentialVersion,
      } } : {}),
      sensitiveService: id => !!sdkBinding?.grants.find(grant => grant.id === id.replace(/^@shadow\//, '') && grant.kind === 'http' && grant.sensitiveResponse),
      authorize:async(_request,signal) => {check();this.assertExecution(botId);await authorize?.(signal);check()},services,storage,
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
        if (!allowedTools.includes(operation) || bot.tools.some(tool => tool.name === operation)) throw new Error('Channel operation is not exposed on this binding.')
        if (context.channelAddress?.platform === 'feishu' && this.channelOperation) {
          if(operation === 'feishu_history')return this.channelOperation({name:operation,args:feishuHistoryArguments.parse(input)},context)
          if(operation === 'feishu_message_get')return this.channelOperation({name:operation,args:feishuMessageArguments.parse(input)},context)
        }
        const tool = context.tools.get(operation)
        if (!tool || !(DISCORD_READ_OPERATIONS as readonly string[]).includes(operation)) throw new Error('Unsupported controlled channel operation.')
        return tool.execute(input,{...context,signal,...(bytes ? {discordAttachmentBytes:true as const} : {})})
      },
      log:async (level,message) => { check(); console[level](`[bot:${botId}] ${message.slice(0,4096)}`) },
    })
    check(); return result
  }
}

export { DirectoryBotService } from './conversation-policy.ts'
