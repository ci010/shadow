import { ReadResourcesSchema, type ReadResources } from './read-scope.ts'
import { BotConnectionPolicy } from '../channels/connection-config.ts'
import { z } from 'zod'
import { BotHostCapabilities } from './host-contract.ts'
import { agentInferenceSchema } from '../agent/inference-schema.ts'
import { inferenceSettings, validateInferenceCapabilities, type LlmRuntimeConfig } from '../agent/llm-config.ts'
import type { ModelInfo } from '../providers/provider.ts'
import { parseDocument } from 'yaml'
import { ConversationBindingSchema } from './contracts.ts'
import { ResourceName, CapabilityGrantSchema } from '../execution/grant-contract.ts'
import { SdkCapabilities } from './sensitive.ts'
import { assertSupportedJsonSchema } from '../execution/grants.ts'
import { DiscordBindingSchema, DiscordHistoryScopeSchema } from '../channels/integration-contract.ts'

/** SDK packages are data at publication time. Only tool invocation executes source. */
export const BotToolNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/)
const names = z.array(BotToolNameSchema).max(64).refine(a => new Set(a).size === a.length, 'Duplicate tool names')
const moduleName = z.string().regex(/^@shadow\/[A-Za-z][A-Za-z0-9_-]{0,127}$/).refine(s => s !== '@shadow/bot-runtime' && s !== '@shadow/bot-sdk', 'Reserved SDK module')
const imports = z.array(moduleName).max(31).refine(a => new Set(a).size === a.length, 'Duplicate imports')
export const BotSourcePathSchema = z.string().min(1).max(256).refine(s =>
  !s.startsWith('/') && !s.includes('\\') && s.split('/').every(p => p !== '' && p !== '.' && p !== '..') && !/[\x00-\x1f\x7f:]/.test(s), 'Use a relative package path without traversal')
// Service receive policy is package-owned. Missing legacy fields narrow to the
// platform's mention/reply/topic default; connection-level `all` is never imported.
// BOT SDK has one authentication path. Shared legacy credential injection is Signal-internal only.
export const BotCapabilityGrantSchema = z.discriminatedUnion('kind', [
  CapabilityGrantSchema.options[0].omit({ credential: true }), CapabilityGrantSchema.options[1],
])
const sdkBinding = { grants: z.array(BotCapabilityGrantSchema).max(32).default([]), sdkCapabilities: SdkCapabilities.optional() }
const binding = ConversationBindingSchema.omit({ agent: true, skills: true, readResources: true }).extend({
  ...sdkBinding, platform: z.enum(['qq', 'feishu', 'wechat']), tools: names,
  trigger: z.enum(['mention', 'all']).default('mention'),
}).strict()
const discord = DiscordBindingSchema.omit({ agentId: true, epochRevision: true, readResources: true, sourceFolders: true }).extend({ ...sdkBinding, platform: z.literal('discord'), tools: names }).strict()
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
const baseDefinition = z.object({
  id: ResourceName,
  prompt: z.string().trim().min(1).max(128_000),
  allowedModules: imports,
  tools: z.array(z.object({
    name: BotToolNameSchema, description: z.string().trim().min(1).max(2000),
    parameters: z.record(z.unknown()).superRefine((s, ctx) => {
      try { assertSupportedJsonSchema(s) } catch { ctx.addIssue({ code: 'custom', message: 'Unsupported tool parameter schema' }) }
    }),
    module: BotSourcePathSchema.refine(s => /\.(?:ts|js|mts|mjs)$/.test(s), 'Expected JS or TS source'),
    export: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/).optional(),
    imports,
  }).strict()).max(64),
  bindings: z.array(BotBindingSchema).max(1000),
  /** BOT-owned legacy connection-policy intersection; never a transport filter. */
  connectionPolicies: z.record(z.string().min(1).max(512), BotConnectionPolicy).optional(),
  /** Omission migrates legacy bindings to subscriptions in memory; [] explicitly receives nothing. */
  subscriptions: z.array(BotSubscriptionSchema).max(1000).optional(),
  /** Owner-approved host SDK operations; omission grants none. Always scoped to the invoking binding. */
  hostCapabilities: BotHostCapabilities.optional(),
  readDomains: z.array(z.string().uuid()).max(32).optional(),
  readResources: ReadResourcesSchema.optional(),
  discordHistory: DiscordHistoryScopeSchema.optional(),
  skills: z.array(z.object({ name: ResourceName, content: z.string().min(1).max(64_000) }).strict()).max(32).optional(),
}).strict()
const definition = z.discriminatedUnion('mode', [
  baseDefinition.extend({ ...agentInferenceSchema.shape, mode: z.literal('service'), agent: z.never().optional() }),
  baseDefinition.extend({ mode: z.literal('personal'), agent: ResourceName }),
]).superRefine((bot, ctx) => {
  if (bot.mode !== 'personal' && bot.bindings.some(binding => binding.platform === 'wechat'))
    ctx.addIssue({ code: 'custom', message: 'WeChat inboxes require a Personal BOT' })
  if (bot.mode === 'personal') {
    if (bot.bindings.some(binding => binding.platform === 'wechat' && binding.trigger !== 'mention'))
      ctx.addIssue({ code: 'custom', message: 'WeChat only supports direct inboxes; omit trigger or use the default' })
    if (bot.bindings.some(binding => binding.platform === 'discord' || binding.tools.length || binding.grants.length || binding.allowFrom !== undefined || Object.keys(binding.parameters).length) || bot.connectionPolicies || bot.tools.length || bot.allowedModules.length || bot.hostCapabilities?.length || bot.readDomains || bot.readResources || bot.discordHistory || bot.skills)
      ctx.addIssue({ code: 'custom', message: 'Personal BOT supports exact QQ/Feishu inboxes or WeChat direct inboxes with ordinary role tools/context only' })
  }
  for (const binding of bot.bindings) {
    if (bot.mode === 'personal' && binding.sdkCapabilities) ctx.addIssue({ code: 'custom', message: 'Personal BOT has no authored SDK capabilities' })
    const modules = new Set(bot.tools.map(tool => tool.module))
    for (const path of [...(binding.sdkCapabilities?.secrets.flatMap(grant => grant.modules) ?? []), ...(binding.sdkCapabilities?.sensitiveCache ?? [])]) {
      if (!BotSourcePathSchema.safeParse(path).success || !modules.has(path)) ctx.addIssue({ code: 'custom', message: 'SDK capability must name a declared tool module' })
    }
    for (const grant of binding.grants) if (grant.kind === 'http' && grant.sensitiveResponse && grant.routes.some(route => route.method !== 'GET' && route.effect !== 'read'))
      ctx.addIssue({ code: 'custom', message: 'Sensitive HTTP responses require acquisition-only routes' })
  }
  const bindingKeys = bot.bindings.map(value => botSubscriptionKey(bindingSubscription(value)))
  if (new Set(bindingKeys).size !== bindingKeys.length) ctx.addIssue({ code: 'custom', message: 'Duplicate binding subscription identity' })
  const subscriptionKeys = (bot.subscriptions ?? []).map(botSubscriptionKey)
  if (new Set(subscriptionKeys).size !== subscriptionKeys.length || subscriptionKeys.some(key => !bindingKeys.includes(key)))
    ctx.addIssue({ code: 'custom', message: 'Subscriptions must uniquely reference this BOT’s existing bindings' })
  const seen = new Set<string>()
  for (const tool of bot.tools) {
    if (seen.has(tool.name)) ctx.addIssue({ code: 'custom', message: `Duplicate tool: ${tool.name}` })
    seen.add(tool.name)
    for (const name of tool.imports) if (!bot.allowedModules.includes(name)) ctx.addIssue({ code: 'custom', message: `Module not allowed: ${name}` })
  }
})
export class BotCredentialMigrationError extends Error {}
export const BotDefinitionSchema = definition
export type BotDefinition = z.infer<typeof BotDefinitionSchema>

/** The top-level Service BOT grant inherited by every binding. */
export function botReadResources(bot: BotDefinition): ReadResources | undefined {
  return bot.mode === 'service' ? bot.readResources : undefined
}

export function subscribedBindings(bot: BotDefinition): BotDefinition['bindings'] {
  const keys = bot.subscriptions && new Set(bot.subscriptions.map(botSubscriptionKey))
  return bot.bindings.filter(binding => !keys || keys.has(botSubscriptionKey(bindingSubscription(binding))))
}
export function bindingSubscribed(bot: BotDefinition, binding: BotDefinition['bindings'][number]): boolean {
  return subscribedBindings(bot).includes(binding)
}

/** Service inference is Bot-wide, not a binding/session selector. */
export function botInferenceSettings(bot: BotDefinition) {
  return bot.mode === 'service' ? inferenceSettings(bot) : {}
}

export function validateBotInference(bot: BotDefinition, defaults: LlmRuntimeConfig, models: ModelInfo[], qualify: (id: string) => string): void {
  if (bot.mode === 'service') validateInferenceCapabilities(bot, defaults, models, qualify(bot.model ?? defaults.model))
}

/** Validate generated data. Deployed configuration is declarative YAML/JSON, never executable TS. */
export interface BotToolContext {
  /** Owner must approve each operation in hostCapabilities. No destinations or local sessions are accepted. */
  wake: { call(input: { action: 'inspect' | 'stop' } | { action: 'set'; intervalMinutes: number }): Promise<unknown> }
  watermark: { call(input: Record<string, unknown>): Promise<unknown> }
  /** Incremental actually-received events from this conversation only; read never acknowledges. */
  messages: { call(input: Record<string, unknown>): Promise<unknown> }
  work: { call(input: Record<string, unknown>): Promise<unknown> }
  /** Explicit send to this invocation's original conversation only; unsupported platforms fail. */
  send: { call(input: { content: string; idempotencyKey: string }): Promise<unknown> }
  /** Explicit binding secretRef + tool module + @shadow/secrets import required. Raw values are visible to code. */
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
  services: { call(name: string, input: Record<string, unknown>): Promise<unknown> }
  channel: { call(operation: string, input: Record<string, unknown>): Promise<unknown> }
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown>; delete(key: string): Promise<unknown> }
  log: { info(message: string): Promise<void>; warn(message: string): Promise<void>; error(message: string): Promise<void> }
  /** Lifetime marker. Cancellation terminates the child and aborts host callbacks. */
  signal: { readonly aborted: boolean; throwIfAborted(): void }
}
export interface BotTool<T = Record<string, unknown>> { description?: string; parameters?: Record<string, unknown>; execute(args: T, ctx: BotToolContext): unknown | Promise<unknown> }
export function defineTool<T = Record<string, unknown>>(tool: BotTool<T>): BotTool<T> { return tool }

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

const identityHeader = z.object({ id: ResourceName, config: BotSourcePathSchema.refine(s => s.endsWith('.json')) }).strict()
const behaviorFields = ['mode', ...Object.keys(agentInferenceSchema.shape), 'agent']
const botHeader = z.union([
  identityHeader.extend({ mode: z.literal('service'), ...agentInferenceSchema.shape }),
  identityHeader.extend({ mode: z.literal('personal'), agent: ResourceName }),
  // Transitional, whole legacy format only: every behavior field stays in JSON.
  identityHeader,
])

/** BOT.md owns id/config, mode, Service inference or Personal agent, then the prompt.
 * JSON owns subscriptions, bindings, modules, tools and scopes/skills.
 * Whole legacy packages are still read without rewriting frozen deployment bytes.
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
  const header = botHeader.parse(document.toJS({ maxAliasCount: 0 }))
  if (!Object.hasOwn(files, header.config)) throw new Error('Bot config file missing')
  const config: unknown = JSON.parse(files[header.config]!)
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.hasOwn(config, 'id') || Object.hasOwn(config, 'prompt')) throw new Error('Bot JSON config must not override identity or prompt')
  if ('mode' in header) {
    for (const key of behaviorFields) if (Object.hasOwn(config, key))
      throw new Error(`Bot field ${key} belongs only in BOT.md; duplicate or mixed formats are not supported`)
  }
  const bindings = (config as { bindings?: unknown }).bindings
  if (Array.isArray(bindings) && bindings.some(binding => binding && typeof binding === 'object' && Array.isArray(binding.grants) && binding.grants.some((grant: unknown) => grant && typeof grant === 'object' && Object.hasOwn(grant, 'credential'))))
    throw new BotCredentialMigrationError('BOT credential injection was removed. Migrate to binding sdkCapabilities.secrets, @shadow/secrets and ctx.secrets.get, plus an HTTP allowedHeaders grant and ctx.services.call headers. Do not copy secret values into BOT source.')
  const { config: _configPath, ...metadata } = header
  const bot = BotDefinitionSchema.parse({ ...config, ...metadata, prompt: match[2] })
  for (const tool of bot.tools) if (!Object.hasOwn(files, tool.module)) throw new Error(`Tool source missing: ${tool.module}`)
  return { bot, format: 'mode' in header ? 'frontmatter' : 'legacy-json', configPath: header.config }
}
