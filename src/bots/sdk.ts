import { BotWakeConfigSchema } from './host-contract.ts'
import { ReadResourcesSchema, type ReadResources } from './read-scope.ts'
import { BotConnectionPolicy } from '../channels/connection-config.ts'
import { z } from 'zod'
import { agentInferenceSchema } from '../agent/inference-schema.ts'
import { inferenceSettings, validateInferenceCapabilities, type LlmRuntimeConfig } from '../agent/llm-config.ts'
import type { ModelInfo } from '../providers/provider.ts'
import { parseDocument } from 'yaml'
import { ConversationBindingSchema } from './contracts.ts'
import { ResourceName } from '../execution/grant-contract.ts'
import { assertSupportedJsonSchema } from '../execution/grants.ts'
import { DiscordBindingSchema, DiscordHistoryScopeSchema } from '../channels/integration-contract.ts'
import { isBuiltinToolSet } from '../tools/toolset.ts'

/** SDK packages are data at publication time. Only tool invocation executes source. */
export const BotToolNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/)
const names = z.array(BotToolNameSchema).max(64).refine(a => new Set(a).size === a.length, 'Duplicate tool names')
export const BotSourcePathSchema = z.string().min(1).max(256).refine(s =>
  !s.startsWith('/') && !s.includes('\\') && s.split('/').every(p => p !== '' && p !== '.' && p !== '..') && !/[\x00-\x1f\x7f:]/.test(s), 'Use a relative package path without traversal')
const entryFileSchema = BotSourcePathSchema.refine(s => /\.(?:[cm]?js|[cm]?ts)$/.test(s), 'Expected JS or TS entry module')
const toolsetListSchema = z.array(z.string().refine(isBuiltinToolSet, 'Unknown built-in toolset')).max(32)
  .refine(a => new Set(a).size === a.length, 'Duplicate toolset names')

// Service receive policy is package-owned. Missing legacy fields narrow to the
// platform's mention/reply/topic default; connection-level `all` is never imported.
const binding = ConversationBindingSchema.omit({ agent: true, skills: true, readResources: true, grants: true }).extend({
  platform: z.enum(['qq', 'feishu', 'wechat']),
  tools: names.optional(),
  trigger: z.enum(['mention', 'all']).default('mention'),
  wake: BotWakeConfigSchema.optional(),
}).strict()
const discord = DiscordBindingSchema.omit({ agentId: true, epochRevision: true, readResources: true, sourceFolders: true, grants: true }).extend({
  platform: z.literal('discord'),
  enabled: z.boolean().default(true),
  trigger: z.enum(['mention', 'all']).default('mention'),
  participants: z.object({
    everyone: z.boolean(),
    userIds: z.array(z.string().regex(/^[0-9]{1,20}$/)).max(1000),
    roleIds: z.array(z.string().regex(/^[0-9]{1,20}$/)).max(250),
  }).strict().default({ everyone: true, userIds: [], roleIds: [] }),
  tools: names.optional(),
  readDomains: z.array(z.string().uuid()).max(32).default([]),
  inheritThreads: z.boolean().default(false),
  manage: z.boolean().default(false),
  wake: BotWakeConfigSchema.optional(),
}).strict()
export const BotBindingSchema = z.discriminatedUnion('platform', [binding, discord])
/** Subscription references select existing authority; they never supply grants or filters. */
export const BotSubscriptionSchema = z.discriminatedUnion('platform', [
  z.object({ platform: z.enum(['qq', 'feishu', 'wechat']), botInstanceId: z.string().min(1).max(512), conversationId: z.string().min(1).max(512) }).strict(),
  z.object({ platform: z.literal('discord'), bindingId: z.string().uuid() }).strict(),
])
export type BotSubscription = z.infer<typeof BotSubscriptionSchema>
export function botSubscriptionKey(ref: BotSubscription): string {
  return JSON.stringify(ref.platform === 'discord' ? [ref.platform, ref.bindingId] : [ref.platform, ref.botInstanceId, ref.conversationId])
}
export function bindingSubscription(binding: z.infer<typeof BotBindingSchema>): BotSubscription {
  return binding.platform === 'discord' ? { platform: 'discord', bindingId: binding.id }
    : { platform: binding.platform, botInstanceId: binding.botInstanceId, conversationId: binding.conversationId }
}

export const BotDeclaredToolSchema = z.object({
  name: BotToolNameSchema,
  description: z.string().trim().min(1).max(2000),
  guidance: z.string().trim().min(1).max(16_000).optional(),
  parameters: z.record(z.unknown()).superRefine((s, ctx) => {
    try { assertSupportedJsonSchema(s) } catch { ctx.addIssue({ code: 'custom', message: 'Unsupported tool parameter schema' }) }
  }),
  module: BotSourcePathSchema.refine(s => /\.(?:[cm]?ts|[cm]?js)$/.test(s), 'Expected JS or TS source'),
  export: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/).optional(),
}).strict()

const baseDefinition = z.object({
  id: ResourceName,
  prompt: z.string().trim().min(1).max(128_000),
  /** Optional single entry JS/TS file exporting defineTool / defineToolSet (auto-detected if omitted). */
  entry: entryFileSchema.optional(),
  /** Optional built-in ToolSets activated for this BOT's model-facing surface. */
  toolsets: toolsetListSchema.optional(),
  /** Optional Agent role inherited by this BOT (e.g. 'general' for personal-style assistants). */
  agent: ResourceName.optional(),
  /** Optional mode tag; unified model derives effective mode automatically ('personal' when agent-backed without service-only fields, otherwise 'service'). */
  mode: z.enum(['service', 'personal']).optional(),
  ...agentInferenceSchema.shape,
  tools: z.array(BotDeclaredToolSchema).max(64).default([]),
  bindings: z.array(BotBindingSchema).max(1000).default([]),
  /** BOT-owned legacy connection-policy intersection; never a transport filter. */
  connectionPolicies: z.record(z.string().min(1).max(512), BotConnectionPolicy).optional(),
  /** Omission migrates legacy bindings to subscriptions in memory; [] explicitly receives nothing. */
  subscriptions: z.array(BotSubscriptionSchema).max(1000).optional(),
  readDomains: z.array(z.string().uuid()).max(32).optional(),
  readResources: ReadResourcesSchema.optional(),
  discordHistory: DiscordHistoryScopeSchema.optional(),
  skills: z.array(z.object({ name: ResourceName, content: z.string().min(1).max(64_000) }).strict()).max(32).optional(),
}).strict()

const definition = baseDefinition.superRefine((bot, ctx) => {
  const effectiveMode = bot.mode ?? (bot.agent ? 'personal' : 'service')
  const hasInference = ['model', 'temperature', 'maxTokens', 'thinking', 'reasoningEffort']
    .some(key => (bot as Record<string, unknown>)[key] !== undefined)
  if (bot.mode === 'service' && bot.agent !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'Legacy mode: service cannot specify agent; omit mode to combine agent with custom tools' })
  }
  if (bot.mode === 'personal') {
    if (!bot.agent) ctx.addIssue({ code: 'custom', message: 'Personal BOT requires an agent role' })
    if (hasInference) ctx.addIssue({ code: 'custom', message: 'Legacy mode: personal inherits role inference settings; omit mode to override inference' })
    if (bot.bindings.some(binding => binding.platform === 'wechat' && binding.trigger !== 'mention'))
      ctx.addIssue({ code: 'custom', message: 'WeChat only supports direct inboxes; omit trigger or use the default' })
    if (bot.bindings.some(binding => binding.platform === 'discord' || (binding.tools?.length ?? 0) > 0 || binding.allowFrom !== undefined || Object.keys(binding.parameters).length || binding.wake !== undefined) || bot.connectionPolicies || bot.tools.length || bot.readDomains || bot.readResources || bot.discordHistory || bot.skills)
      ctx.addIssue({ code: 'custom', message: 'Personal BOT supports exact QQ/Feishu inboxes or WeChat direct inboxes with ordinary role tools/context only' })
  }
  if (bot.bindings.some(binding => binding.platform === 'discord' && binding.observation && binding.wake))
    ctx.addIssue({ code: 'custom', message: 'Observation bindings cannot configure periodic wake' })
  if (bot.bindings.some(binding => binding.platform === 'wechat' && binding.wake))
    ctx.addIssue({ code: 'custom', message: 'WeChat bindings do not support periodic wake' })
  if (effectiveMode !== 'personal' && bot.bindings.some(binding => binding.platform === 'wechat'))
    ctx.addIssue({ code: 'custom', message: 'WeChat inboxes require a Personal BOT (specify agent)' })
  if (bot.bindings.some(binding => binding.platform === 'wechat' && binding.trigger !== 'mention'))
    ctx.addIssue({ code: 'custom', message: 'WeChat only supports direct inboxes; omit trigger or use the default' })
  const bindingKeys = bot.bindings.map(value => botSubscriptionKey(bindingSubscription(value)))
  if (new Set(bindingKeys).size !== bindingKeys.length) ctx.addIssue({ code: 'custom', message: 'Duplicate binding subscription identity' })
  const subscriptionKeys = (bot.subscriptions ?? []).map(botSubscriptionKey)
  if (new Set(subscriptionKeys).size !== subscriptionKeys.length || subscriptionKeys.some(key => !bindingKeys.includes(key)))
    ctx.addIssue({ code: 'custom', message: 'Subscriptions must uniquely reference this BOT’s existing bindings' })
  const seen = new Set<string>()
  for (const tool of bot.tools) {
    if (seen.has(tool.name)) ctx.addIssue({ code: 'custom', message: `Duplicate tool: ${tool.name}` })
    seen.add(tool.name)
  }
}).transform(bot => ({
  ...bot,
  mode: (bot.mode ?? (bot.agent ? 'personal' : 'service')) as 'service' | 'personal',
}))

export class BotSdkMigrationError extends Error {}
export const BotDefinitionSchema = definition
export type BotDefinition = z.infer<typeof BotDefinitionSchema>

/** Whether a BOT inherits an ordinary built-in/workspace Agent role (the unified personal specialization). */
export function isAgentBackedBot(bot: Pick<BotDefinition, 'mode' | 'agent'>): boolean {
  return !!bot.agent
}

/** The top-level BOT read grant inherited by every binding. */
export function botReadResources(bot: BotDefinition): ReadResources | undefined {
  return bot.readResources
}

export function subscribedBindings(bot: BotDefinition): BotDefinition['bindings'] {
  const keys = bot.subscriptions && new Set(bot.subscriptions.map(botSubscriptionKey))
  return bot.bindings.filter(binding => !keys || keys.has(botSubscriptionKey(bindingSubscription(binding))))
}
export function bindingSubscribed(bot: BotDefinition, binding: BotDefinition['bindings'][number]): boolean {
  return subscribedBindings(bot).includes(binding)
}

/** BOT-wide inference overrides (available to any unified BOT; omitted fields inherit defaults/role). */
export function botInferenceSettings(bot: BotDefinition) {
  return inferenceSettings(bot)
}

export function validateBotInference(bot: BotDefinition, defaults: LlmRuntimeConfig, models: ModelInfo[], qualify: (id: string) => string): void {
  if (bot.model !== undefined || bot.temperature !== undefined || bot.maxTokens !== undefined || bot.thinking !== undefined || bot.reasoningEffort !== undefined) {
    validateInferenceCapabilities(bot, defaults, models, qualify(bot.model ?? defaults.model))
  }
}

/** Validate generated data. Deployed configuration is declarative YAML/JSON, never executable TS. */
export interface BotToolContext {
  /** Direct access to regular Project Agent tools (e.g. read, write, search, exec, invoke_tool, sql). */
  tools: Readonly<Record<string, (input?: Record<string, unknown>) => Promise<unknown>>>
  /** Scoped to the invoking binding. No destinations or local sessions are accepted. */
  wake: { call(input: { action: 'inspect' | 'stop' } | { action: 'set'; intervalMinutes: number }): Promise<unknown> }
  watermark: { call(input: Record<string, unknown>): Promise<unknown> }
  /** Incremental actually-received events from this conversation only; read never acknowledges. */
  messages: { call(input: Record<string, unknown>): Promise<unknown> }
  work: { call(input: Record<string, unknown>): Promise<unknown> }
  /** Explicit send to this invocation's original conversation only; unsupported platforms fail. */
  send: { call(input: { content: string; idempotencyKey: string }): Promise<unknown> }
  /** Read a known ref from the current Project. Raw values are visible to BOT code. */
  secrets: { get(secretRef: string): Promise<string> }
  crypto: {
    base64url(text: string): Promise<string>
    sign(input: { algorithm: 'RS256'; privateKey: string; data: string }): Promise<string>
  }
  sensitiveCache: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown, options: { ttlMs: number; refreshBeforeMs?: number }): Promise<unknown>
    invalidate(key: string): Promise<unknown>
    getOrCreate<T>(key: string, options: { ttlMs: number; refreshBeforeMs?: number }, create: () => Promise<T>): Promise<T>
  }
  channel: { call(operation: string, input: Record<string, unknown>): Promise<unknown>; attachmentBytes(input: Record<string, unknown>): Promise<{ bytes: Uint8Array; filename: string; mime: string; size: number }> }
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown>; delete(key: string): Promise<unknown> }
  log: { info(message: string): Promise<void>; warn(message: string): Promise<void>; error(message: string): Promise<void> }
  /** Lifetime marker. Cancellation terminates the child and aborts host callbacks. */
  signal: { readonly aborted: boolean; throwIfAborted(): void }
}
export interface BotTool<T = Record<string, unknown>> {
  name?: string
  description?: string
  guidance?: string
  parameters?: Record<string, unknown>
  execute(args: T, ctx: BotToolContext): unknown | Promise<unknown>
}
export interface BotToolSet {
  name?: string
  description?: string
  instruction?: string
  tools: Record<string, BotTool<any>> | BotTool<any>[]
}
export function defineTool<T = Record<string, unknown>>(tool: BotTool<T>): BotTool<T> { return tool }
export function defineToolSet(toolset: BotToolSet): BotToolSet { return toolset }

const AUTO_ENTRY_CANDIDATES = ['bot.js', 'bot.mjs', 'bot.ts', 'bot.mts', 'index.js', 'index.mjs', 'index.ts', 'index.mts'] as const

/** Detect an implicit entry module in a BOT package when `entry` is omitted and no explicit JSON tools list is provided. */
export function resolveBotEntry(files: Readonly<Record<string, string>>, declared?: string): string | undefined {
  if (declared) return declared
  return AUTO_ENTRY_CANDIDATES.find(name => Object.hasOwn(files, name))
}

export function validateBotFiles(files: Record<string, string>): void {
  const entries = Object.entries(files)
  if (!entries.length || entries.length > 128) throw new Error('Bot package requires 1–128 files')
  let bytes = 0
  for (const [path, text] of entries) {
    BotSourcePathSchema.parse(path)
    if (typeof text !== 'string' || Buffer.byteLength(text) > 512_000) throw new Error('Bot file exceeds size limit')
    bytes += Buffer.byteLength(text)
  }
  if (bytes > 2_000_000) throw new Error('Bot package exceeds size limit')
}

const identityHeader = z.object({
  id: ResourceName,
  config: BotSourcePathSchema.refine(s => s.endsWith('.json')).optional(),
  entry: entryFileSchema.optional(),
  toolsets: toolsetListSchema.optional(),
}).strict()

const behaviorFields = ['mode', ...Object.keys(agentInferenceSchema.shape), 'agent', 'entry', 'toolsets']
const botHeader = identityHeader.extend({
  mode: z.enum(['service', 'personal']).optional(),
  agent: ResourceName.optional(),
  ...agentInferenceSchema.shape,
}).strict()

/** BOT.md owns id, optional config/entry/toolsets/agent/mode/inference, then the prompt.
 * Optional companion JSON (default bot.json when present) owns subscriptions, bindings, modules, tools and scopes/skills.
 * Whole legacy packages (with mode in JSON) remain readable without rewriting frozen deployment bytes.
 * Split/duplicate behavior fields are rejected; neither file overrides the other.
 * No module is imported, evaluated or compiled by this pure parser.
 */
export function parseBot(files: Record<string, string>): BotDefinition {
  return parseBotPackage(files).bot
}

/** Format is reported only after the complete strict parse succeeds. These names
 * describe supported layouts, not a new persisted format-version field. */
export function parseBotPackage(files: Record<string, string>): { bot: BotDefinition; format: 'frontmatter' | 'legacy-json'; configPath: string } {
  validateBotFiles(files)
  const markdown = files['BOT.md']
  const match = typeof markdown === 'string' && /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(markdown)
  if (!match) throw new Error('BOT.md requires YAML frontmatter and a prompt')
  const document = parseDocument(match[1]!, { uniqueKeys: true })
  if (document.errors.length) throw new Error('Invalid BOT.md frontmatter')
  const rawHeader = document.toJS({ maxAliasCount: 0 })
  const header = botHeader.parse(rawHeader)
  const configPath = header.config ?? (Object.hasOwn(files, 'bot.json') ? 'bot.json' : undefined)
  if (header.config !== undefined && !Object.hasOwn(files, header.config)) throw new Error('Bot config file missing')
  const config: unknown = configPath ? JSON.parse(files[configPath]!) : {}
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.hasOwn(config, 'id') || Object.hasOwn(config, 'prompt')) throw new Error('Bot JSON config must not override identity or prompt')
  const headerHasBehavior = behaviorFields.some(key => Object.hasOwn(header, key) && (header as Record<string, unknown>)[key] !== undefined)
  if (headerHasBehavior) {
    for (const key of behaviorFields) if (Object.hasOwn(config, key))
      throw new Error(`Bot field ${key} belongs only in BOT.md; duplicate or mixed formats are not supported`)
  }
  const legacy = config as Record<string, unknown>
  const bindings = legacy.bindings
  if (['allowedModules', 'hostCapabilities'].some(key => Object.hasOwn(legacy, key)) ||
    Array.isArray(legacy.tools) && legacy.tools.some(tool => tool && typeof tool === 'object' && ['imports', 'capabilities', 'grants'].some(key => Object.hasOwn(tool, key))) ||
    Array.isArray(bindings) && bindings.some(binding => binding && typeof binding === 'object' && ['grants', 'sdkCapabilities'].some(key => Object.hasOwn(binding, key))))
    throw new BotSdkMigrationError('Legacy BOT SDK authorization was removed. Import shadow/sdk; remove allowedModules, tool.imports/capabilities/grants, hostCapabilities and binding.sdkCapabilities; remove binding.grants and binding.services; use fetch directly. No automatic migration or publication. Secrets use current-Project refs directly; never copy values into source.')
  if (Array.isArray(bindings) && bindings.some(binding => binding && typeof binding === 'object' && Object.hasOwn(binding, 'services')))
    throw new BotSdkMigrationError('BOT binding.services was removed. Remove it and replace ctx.services.call with direct fetch. Use current-Project secret refs in code; never copy values into source.')
  const { config: _configPath, ...metadata } = header
  const declaredEntry = header.entry
  const resolvedEntry = resolveBotEntry(files, declaredEntry)
  if (declaredEntry && !Object.hasOwn(files, declaredEntry)) throw new Error(`BOT entry source missing: ${declaredEntry}`)
  const hasJsonBehavior = Object.hasOwn(legacy, 'mode') || Object.hasOwn(legacy, 'agent')
  const bot = BotDefinitionSchema.parse({
    ...config,
    ...metadata,
    ...(resolvedEntry && !declaredEntry ? { entry: resolvedEntry } : {}),
    prompt: match[2],
  })
  for (const tool of bot.tools) if (!Object.hasOwn(files, tool.module)) throw new Error(`Tool source missing: ${tool.module}`)
  const isLegacyJson = !headerHasBehavior && hasJsonBehavior
  return { bot, format: isLegacyJson ? 'legacy-json' : 'frontmatter', configPath: configPath ?? 'bot.json' }
}
