import { deepseekAccountAuth } from './deepseek-account-auth.ts'
import { copilotUsage, deepseekUsage, fetchAccountUsage, isOfficialDeepSeek, unavailableUsage } from './account-usage.ts'
import type { ProviderUsage } from '../shared/provider-usage.ts'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { RuntimeDiagnosticLog, ReadinessResult } from '../runtime/diagnostic-log.ts'
import { normalizeCopilotHost } from '../shared/copilot-host.ts'
import { z } from 'zod'
import type { GatewayPlugin } from '../gateway/types.ts'
import { ConfigStore, REDACTED_SECRET } from '../config/store.ts'
import { ConfigSchema, type Config } from '../config/schema.ts'
import { DEFAULT_COPILOT_MODEL } from '../config/defaults.ts'
import { parseModelSpec } from './aggregated.ts'
import { LEGACY_COPILOT_ERROR, rejectLegacyCopilot, detectProvider, providerType, knownProviderNames, resolveProviderSettings, isCopilotProviderType, copilotAuthForInstance } from './factory.ts'
import { CopilotAuthenticatorV2 } from './copilot-v2.ts'
import {
  CopilotAuthenticator,
  CopilotAuthError,
  type CopilotGrant,
  type DeviceAuthorization,
  type CopilotAuthFailure,
  type CopilotAuthStage,
} from './copilot.ts'

export interface ProviderSetupStatus {
  provider: string
  type?: string
  name?: string
  model: string
  authMode: 'api-key' | 'copilot' | 'deepseek-account' | 'none'
  ready: boolean
  reason?: string
  baseUrl?: string
  host?: string
  hasApiKey: boolean
}

export interface ConfiguredProvider {
  provider: string
  type?: string
  name?: string
  authMode: 'api-key' | 'copilot' | 'deepseek-account' | 'none'
  hasApiKey: boolean
  baseUrl?: string
  host?: string
  model?: string
  reason?: string
}

type LoginState = 'pending' | 'succeeded' | 'denied' | 'expired' | 'cancelled' | 'error'
export interface LoginStatus {
  loginId: string
  host?: string
  state: LoginState
  message?: string
  errorStage?: CopilotAuthStage
  httpStatus?: number
  errorCode?: CopilotAuthFailure
  userCode?: string
  verificationUri?: string
  expiresAt?: number
  intervalMs?: number
}

const ProviderName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)
const Model = z.string().trim().min(1).max(256).refine((value) => !/[\s\x00-\x1f]/.test(value))
const AttemptId = z.string().uuid()
const SetupRequest = z.object({
  provider: ProviderName.optional(),
  type: ProviderName.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  model: Model.or(z.literal('')).optional(),
  apiKey: z.string().trim().max(16_384).refine((value) => value !== REDACTED_SECRET && !/[\r\n\x00]/.test(value)).optional(),
  baseUrl: z.string().trim().max(2048).refine((value) => {
    if (!value) return true
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    } catch { return false }
  }).optional(),
}).strict().refine(({ model, provider, type }) => {
  // OAuth connections must first register an instance for their login flow.
  if (!provider && (!type || isCopilotProviderType(type) || type === 'deepseek-account' || type === 'copilot-v1')) return false
  if (!model) return true
  const spec = parseModelSpec(model)
  return !spec.provider || spec.provider === provider
})
const CopilotHost = z.string().max(253).refine((value) => {
  try { normalizeCopilotHost(value); return true } catch { return false }
}).transform((value) => normalizeCopilotHost(value))
const LoginInput = z.object({
  model: Model.optional(), attemptId: AttemptId.optional(), reauthenticate: z.boolean().optional(),
  host: CopilotHost.optional(),
}).strict()
type SetupRequest = z.infer<typeof SetupRequest>
type SetupInput = SetupRequest & { provider: string }

interface Flow {
  host?: string
  status: LoginStatus
  model: string
  config?: Config
  createdAt: number
  retainUntil: number
  controller: AbortController
  started: Promise<LoginStatus & Partial<ProviderSetupStatus>>
  done?: Promise<void>
  reauthenticate?: boolean
}

interface SetupOptions {
  instanceId?: string
  accountHome?: string
  accountAuth?: (home: string, id: string) => ReturnType<typeof deepseekAccountAuth>
  diagnostics?: RuntimeDiagnosticLog
  getConfig: () => Config
  store: ConfigStore
  auth?: CopilotAuthenticator
  fetch?: typeof fetch
  now?: () => number
}

const LOGIN_STATUS_TTL_MS = 10 * 60_000

// Preview during API-key checks, then allocate again inside the serialized store update.
// Keep the high-water mark even when the last connection is removed.
function nextProviderId(raw: Record<string, unknown>, type: string, active: Config, reserved: (prefix: string) => boolean): string {
  const prefix = isCopilotProviderType(type) ? 'copilot' : type.length > 47 ? 'custom' : type
  const counters = z.record(z.string(), z.number().int().nonnegative()).parse(raw.providerSequences ?? {})
  let last = Object.hasOwn(counters, prefix) ? counters[prefix] : 0
  for (const id of [...Object.keys(raw.providers ?? {}), ...Object.keys(active.providers)]) {
    if (id === prefix) last = Math.max(last, 1)
    if (!id.startsWith(`${prefix}-`)) continue
    const suffix = id.slice(prefix.length + 1)
    if (/^[1-9]\d*$/.test(suffix) && Number.isSafeInteger(Number(suffix))) last = Math.max(last, Number(suffix))
  }
  if (last === 0 && reserved(prefix)) last = 1
  if (!Number.isSafeInteger(last + 1)) throw new Error('Provider ID range exhausted')
  raw.providerSequences = { ...counters, [prefix]: last + 1 }
  return ProviderName.parse(last === 0 ? prefix : `${prefix}-${last + 1}`)
}

function changeSelection(raw: Record<string, unknown>, input: SetupInput): Record<string, unknown> {
  const providers = { ...(raw.providers as Record<string, Record<string, unknown>> ?? {}) }
  const provider = { ...providers[input.provider] }
  rejectLegacyCopilot(String(input.type ?? provider.type ?? input.provider))
  if (input.type !== undefined) {
    if (providers[input.provider] && (provider.type ?? input.provider) !== input.type) throw new Error('Provider type cannot change')
    provider.type = input.type
  }
  if (input.name !== undefined) provider.name = input.name
  if (input.apiKey !== undefined) provider.apiKey = input.apiKey
  if (input.baseUrl !== undefined) {
    if (input.baseUrl) provider.baseUrl = input.baseUrl
    else delete provider.baseUrl
  }
  providers[input.provider] = provider
  return {
    ...raw,
    providers,
    ...(input.model ? { agent: { ...(raw.agent as Record<string, unknown> ?? {}), model: `${parseModelSpec(input.model).model}@${input.provider}` } } : {}),
  }
}

function safeBaseUrl(baseUrl?: string): string | undefined {
  if (!baseUrl) return undefined
  try {
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined
    return baseUrl
  } catch { return undefined }
}

/** Provider-owned authentication lifecycle, independent of any chat channel. */
export class ProviderSetup {
  private readonly children = new Map<string, ProviderSetup>()
  private readonly rootAuth: CopilotAuthenticator
  private get instanceId(): string { return this.options.instanceId ?? 'copilot' }
  private instance(id = 'copilot'): ProviderSetup {
    rejectLegacyCopilot(providerType(this.options.getConfig(), id))
    if (id === this.instanceId) return this
    if (!ProviderName.safeParse(id).success || !isCopilotProviderType(providerType(this.options.getConfig(), id))) throw new Error('Unknown Copilot instance')
    let child = this.children.get(id)
    if (!child) {
      child = new ProviderSetup({ ...this.options, instanceId: id, auth: this.rootAuth })
      this.children.set(id, child)
    }
    return child
  }
  private readonly auth: CopilotAuthenticator
  private readonly request: typeof fetch
  private readonly now: () => number
  private readonly flows = new Map<string, Flow>()
  private active?: Flow
  private readonly shutdown = new AbortController()
  private readonly cleanupTimer: ReturnType<typeof setInterval>
  private readonly readiness = new Map<string, { revision: number; host: string; config: Config; until: number; value: Promise<ProviderSetupStatus> }>()

  constructor(private readonly options: SetupOptions) {
    this.rootAuth = options.auth ?? new CopilotAuthenticatorV2()
    this.auth = this.rootAuth.forInstance(this.instanceId)
    this.request = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.cleanupTimer = setInterval(() => this.prune(), 30_000)
    this.cleanupTimer.unref()
  }

  invalidate(): void {
    this.readiness.clear()
    for (const child of this.children.values()) child.invalidate()
  }

  private accountAuth(id: string) {
    return (this.options.accountAuth ?? deepseekAccountAuth)(this.options.accountHome ?? this.options.getConfig().agent.workspace, id)
  }

  private allocateId(raw: Record<string, unknown>, type: string): string {
    const config = this.options.getConfig()
    return nextProviderId(raw, type, config, prefix => {
      // Default IDs can own credentials even without a providers entry.
      if (prefix === 'copilot') return this.rootAuth.hasStoredProfile()
      if (prefix === 'deepseek-account') return this.accountAuth(prefix).hasStoredProfile()
      return !!resolveProviderSettings(config, prefix).apiKey
    })
  }

  configured(): ConfiguredProvider[] {
    const config = this.options.getConfig()
    const spec = parseModelSpec(config.agent.model)
    const defaultProvider = spec.provider ?? detectProvider(spec.model)
    const names = new Set([...Object.keys(config.providers), ...knownProviderNames(), defaultProvider])
    const providers: ConfiguredProvider[] = []
    for (const provider of names) {
      const entry = config.providers[provider]
      const type = providerType(config, provider)
      if (type === 'copilot-v1') {
        providers.push({ provider, type, name: entry?.name, authMode: 'api-key', hasApiKey: false, reason: 'retired_copilot' })
        continue
      }
      const auth = isCopilotProviderType(type) ? copilotAuthForInstance(config, provider, this.rootAuth) : undefined
      let cachedCopilot = false
      let credentialStorageError = false
      try { cachedCopilot = !!auth && (auth.hasAccessToken() || auth.hasValidApiKey()) }
      catch (error) {
        if (!(error instanceof CopilotAuthError) || error.code !== 'storage') throw error
        credentialStorageError = true
      }
      const settings = resolveProviderSettings(config, provider)
      const explicit = entry && (entry.type || type === 'deepseek-account' || isCopilotProviderType(type) || entry.apiKey?.trim() ||
        entry.baseUrl?.trim() || entry.quickModel?.trim() ||
        Object.keys(entry.modelContextWindows ?? {}).length > 0)
      if (!explicit && !settings.apiKey.trim() && !(isCopilotProviderType(type) && (cachedCopilot || credentialStorageError))) continue
      const baseUrl = safeBaseUrl(settings.baseUrl)
      providers.push({
        provider, ...(entry?.type ? { type } : {}), ...(entry?.name ? { name: entry.name } : {}),
        authMode: settings.authMode,
        ...(credentialStorageError ? { reason: 'storage_error' } : {}),
        ...(isCopilotProviderType(type) ? { host: auth!.getHost() } : {}),
        hasApiKey: !!settings.apiKey,
        ...(baseUrl ? { baseUrl } : {}),
        ...(provider === defaultProvider ? { model: config.agent.model } : {}),
      })
    }
    return providers.sort((a, b) => a.provider.localeCompare(b.provider))
  }

  private async accountUsage(id: string, requestSignal: AbortSignal): Promise<ProviderUsage> {
    const config = this.options.getConfig()
    const type = providerType(config, id)
    const signal = AbortSignal.any([requestSignal, this.shutdown.signal, AbortSignal.timeout(5_000)])
    try {
      if (type === 'deepseek') {
        const { apiKey, baseUrl } = resolveProviderSettings(config, id)
        if (!apiKey.trim() || !isOfficialDeepSeek(baseUrl)) return unavailableUsage
        const result = await fetchAccountUsage(this.request, 'https://api.deepseek.com/user/balance',
          { accept: 'application/json', authorization: `Bearer ${apiKey}` }, deepseekUsage, signal)
        const current = this.options.getConfig()
        const settings = resolveProviderSettings(current, id)
        return providerType(current, id) === type && settings.apiKey === apiKey && isOfficialDeepSeek(settings.baseUrl) ? result : unavailableUsage
      }
      if (isCopilotProviderType(type)) {
        const auth = copilotAuthForInstance(config, id, this.rootAuth)
        if (!(auth instanceof CopilotAuthenticatorV2)) return unavailableUsage
        const lease = await auth.acquireLease(signal)
        const result = await fetchAccountUsage(this.request, `https://api.${lease.host}/copilot_internal/user`, {
          accept: 'application/json', authorization: `Bearer ${lease.token}`, 'Copilot-Integration-Id': 'copilot-developer-app',
        }, copilotUsage, signal)
        return providerType(this.options.getConfig(), id) === type && auth.getRevision() === lease.revision ? result : unavailableUsage
      }
    } catch { /* Account usage is advisory; never return upstream errors or credential details. */ }
    return unavailableUsage
  }

  async status(refresh = false, provider?: string): Promise<ProviderSetupStatus> {
    const config = this.options.getConfig()
    const selected = parseModelSpec(config.agent.model)
    const primaryId = selected.provider ?? detectProvider(selected.model)
    const targetId = provider ?? primaryId
    const type = providerType(config, targetId)
    if (type === 'copilot-v1') return {
      provider: targetId, type: 'copilot-v1',
      ...(config.providers[targetId]?.name ? { name: config.providers[targetId].name } : {}),
      model: targetId === primaryId ? config.agent.model : '',
      authMode: 'api-key', hasApiKey: false, ready: false, reason: 'retired_copilot',
    }
    if (type === 'deepseek-account') return this.check(config, this.shutdown.signal, refresh, targetId)
    const auth = copilotAuthForInstance(config, isCopilotProviderType(type) ? targetId : 'copilot', this.rootAuth)
    const cached = this.readiness.get(targetId)
    if (!refresh && cached?.revision === auth.getRevision() && cached.host === auth.getHost() && cached.config === config && cached.until > this.now()) return cached.value
    const value = this.check(config, this.shutdown.signal, refresh, targetId)
    this.readiness.set(targetId, { revision: auth.getRevision(), host: auth.getHost(), config, until: this.now() + 30_000, value })
    return value
  }

  private async check(config: Config, signal = this.shutdown.signal, refresh = false, connection?: string): Promise<ProviderSetupStatus> {
    const spec = parseModelSpec(config.agent.model)
    const primary = spec.provider ?? detectProvider(spec.model)
    const provider = connection ?? primary
    const type = providerType(config, provider)
    const auth = isCopilotProviderType(type) ? copilotAuthForInstance(config, provider, this.rootAuth) : this.auth
    const settings = resolveProviderSettings(config, provider)
    const status: ProviderSetupStatus = {
      provider, type, name: config.providers[provider]?.name,
      model: provider === primary ? config.agent.model : '',
      authMode: settings.authMode,
      ready: false,
      baseUrl: safeBaseUrl(settings.baseUrl),
      hasApiKey: !!settings.apiKey,
    }
    if (settings.authMode === 'deepseek-account') {
      const ready = this.accountAuth(provider).ready()
      return { ...status, ready, reason: ready ? undefined : 'missing_credentials' }
    }
    if (settings.authMode === 'copilot') {
      status.host = auth.getHost()
      try {
        await auth.getApiKey(signal, refresh)
        if (status.host !== auth.getHost()) throw new CopilotAuthError('cancelled')
        status.ready = true
      } catch (error) {
        const code = error instanceof CopilotAuthError ? error.code : 'network'
        status.reason = code === 'missing' ? 'missing_credentials'
          : code === 'denied' ? 'invalid_credentials'
          : code === 'network' ? 'network_error'
          : `${code}_error`
      }
      return status
    }
    if (!status.baseUrl) return { ...status, reason: 'missing_base_url' }
    if (!settings.apiKey && settings.authMode === 'api-key') return { ...status, reason: 'missing_credentials' }
    if (settings.authMode === 'none') return { ...status, ready: true }
    let httpStatus: number | undefined
    const finish = (result: ReadinessResult): ProviderSetupStatus => {
      this.options.diagnostics?.providerReadiness(provider, httpStatus, result)
      return result === 'ready' ? { ...status, ready: true } : { ...status, reason: result }
    }
    try {
      const headers: Record<string, string> = type === 'anthropic'
        ? { 'x-api-key': settings.apiKey, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${settings.apiKey}` }
      const base = status.baseUrl.replace(/\/+$/, '')
      // OpenRouter’s public model catalog does not establish that the key is valid.
      const endpoint = type === 'openrouter' && base === 'https://openrouter.ai/api/v1' ? 'key' : 'models'
      const response = await this.request(`${base}/${endpoint}`, {
        headers, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      })
      httpStatus = response.status
      await response.body?.cancel()
      if (response.status === 401) return finish('invalid_credentials')
      // Agnes account/API-key permissions can deny access without rejecting the key.
      // Do not present a forbidden model listing as proof that credentials are wrong.
      if (response.status === 403) return finish(type === 'agnes' ? 'permission_denied' : 'invalid_credentials')
      if (!response.ok && (endpoint === 'key' || (response.status !== 404 && response.status !== 405))) return finish('network_error')
      return finish('ready')
    } catch {
      return finish(signal.aborted ? 'cancelled_error' : 'network_error')
    }
  }

  private canSaveWithoutModel(input: SetupRequest): boolean {
    return (input.type ?? (input.provider && providerType(this.options.getConfig(), input.provider))) === 'openrouter'
  }

  async save(request: SetupRequest, signal?: AbortSignal): Promise<ProviderSetupStatus> {
    const snapshot = await this.options.store.read()
    const createType = request.provider ? undefined : request.type
    const input = { ...request, provider: request.provider ?? this.allocateId(snapshot, ProviderName.parse(createType)) }
    if ((input.type ?? providerType(this.options.getConfig(), input.provider)) === 'deepseek-account' && (input.apiKey || input.baseUrl)) throw new Error('Account provider endpoints and authentication are fixed')
    if (!input.model && !this.canSaveWithoutModel(input)) throw new Error('A model is required for this provider')
    this.cancelActive()
    const raw = changeSelection(snapshot, input)
    const candidate = ConfigSchema.parse(raw)
    const active = this.options.getConfig()
    if (candidate.providers[input.provider].apiKey === undefined) {
      candidate.providers[input.provider].apiKey = active.providers[input.provider]?.apiKey
    }
    const combined = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal
    const status = await this.check(candidate, combined, false, input.provider)
    if (!status.ready) return status
    await this.options.store.update(current => {
      if (!createType) return changeSelection(current, input)
      const provider = this.allocateId(current, createType)
      status.provider = provider
      if (input.model) status.model = `${parseModelSpec(input.model).model}@${provider}`
      return changeSelection(current, { ...input, provider })
    }, combined)
    this.invalidate()
    return status
  }

  signOut(): void {
    this.cancelActive()
    this.invalidate()
    this.auth.signOut()
  }

  /** Remove a shared connection without rewriting defaults or session history. */
  async removeConnection(signal?: AbortSignal): Promise<void> {
    this.signOut()
    await Promise.allSettled([...new Set(this.flows.values())].flatMap(flow => [flow.started, flow.done]))
    await this.options.store.update(raw => {
      const providers = { ...(raw.providers as Record<string, unknown> ?? {}) }
      // Legacy default connections predate the sequence counter.
      if (this.instanceId === 'copilot' && providers.copilot) {
        const counters = (raw.providerSequences ?? {}) as Record<string, number>
        raw.providerSequences = { ...counters, copilot: Math.max(1, counters.copilot ?? 0) }
      }
      delete providers[this.instanceId]
      return { ...raw, providers }
    }, signal)
    this.flows.clear()
    this.active = undefined
    this.invalidate()
  }

  start(model?: string, attemptId: string = randomUUID(), requestSignal?: AbortSignal, reauthenticate = false, host?: string): Promise<LoginStatus & Partial<ProviderSetupStatus>> {
    rejectLegacyCopilot(providerType(this.options.getConfig(), this.instanceId))
    this.prune()
    const targetHost = normalizeCopilotHost(host ?? this.auth.getHost())
    const known = this.flows.get(attemptId)
    if (known) {
      if (known.host && known.host !== targetHost) return Promise.reject(new Error('Sign-in attempt belongs to another GitHub host.'))
      return known.status.state === 'pending' ? known.started : Promise.resolve({ ...known.status })
    }
    if (this.shutdown.signal.aborted) return Promise.reject(new CopilotAuthError('cancelled'))
    // Bound retained statuses/tombstones rather than letting clients grow them forever.
    if (this.flows.size >= 128) return Promise.reject(new Error('Too many sign-in attempts. Restart the application.'))
    if (this.active?.status.state === 'pending') {
      if (this.active.host !== targetHost) return Promise.reject(new Error('Cancel the current sign-in before changing GitHub host.'))
      this.flows.set(attemptId, this.active)
      return this.active.started
    }
    const current = parseModelSpec(this.options.getConfig().agent.model)
    const requested = model ? parseModelSpec(model) : undefined
    if (requested?.provider && requested.provider !== this.instanceId) return Promise.reject(new Error('Select a Copilot model.'))
    const flow: Flow = {
      reauthenticate, host: targetHost,
      status: { loginId: attemptId, state: 'pending', host: targetHost },
      model: `${requested?.model ?? ((current.provider ?? detectProvider(current.model)) === this.instanceId ? current.model : DEFAULT_COPILOT_MODEL)}@${this.instanceId}`,
      controller: new AbortController(),
      config: this.options.getConfig(),
      createdAt: this.now(),
      retainUntil: this.now() + LOGIN_STATUS_TTL_MS,
      started: Promise.resolve({ loginId: attemptId, state: 'pending' }),
    }
    this.flows.set(attemptId, flow)
    this.active = flow
    const onAborted = () => this.cancel(attemptId)
    requestSignal?.addEventListener('abort', onAborted, { once: true })
    if (requestSignal?.aborted) onAborted()
    flow.started = this.begin(flow).finally(() => requestSignal?.removeEventListener('abort', onAborted))
    return flow.started
  }

  private async begin(flow: Flow): Promise<LoginStatus & Partial<ProviderSetupStatus>> {
    const signal = flow.controller.signal
    try {
      signal.throwIfAborted()
      if (!flow.reauthenticate && flow.host === this.auth.getHost()) {
        try {
          await this.auth.getApiKey(signal, true)
          const status = await this.commit(flow)
          signal.throwIfAborted()
          this.finish(flow, { loginId: flow.status.loginId, state: 'succeeded' })
          return { ...flow.status, ...status }
        } catch (error) {
          if (!(error instanceof CopilotAuthError) || !['missing', 'denied'].includes(error.code)) throw error
        }
      }
      const device = await this.auth.startDeviceLogin(signal, flow.host)
      signal.throwIfAborted()
      flow.status = {
        ...flow.status,
        userCode: device.userCode,
        verificationUri: device.verificationUri,
        expiresAt: device.expiresAt,
        intervalMs: device.intervalMs,
      }
      flow.done = this.poll(flow, device)
      return { ...flow.status }
    } catch (error) {
      this.fail(flow, error)
      return { ...flow.status }
    }
  }

  private async poll(flow: Flow, device: DeviceAuthorization): Promise<void> {
    const expiration = AbortSignal.timeout(Math.max(1, Math.ceil(device.expiresAt - this.now())))
    const signal = AbortSignal.any([flow.controller.signal, expiration])
    try {
      const grant = await this.auth.completeDeviceLogin(device, signal, (ms) => { flow.status.intervalMs = ms })
      signal.throwIfAborted()
      await this.commit(flow, grant, signal)
      signal.throwIfAborted()
      this.finish(flow, { loginId: flow.status.loginId, state: 'succeeded' })
    } catch (error) {
      this.fail(flow, expiration.aborted && !flow.controller.signal.aborted ? new CopilotAuthError('expired') : error)
    }
  }

  private async commit(flow: Flow, grant?: CopilotGrant, signal = flow.controller.signal): Promise<ProviderSetupStatus> {
    const input = { provider: this.instanceId, model: flow.model }
    let rollback: (() => void) | undefined
    try {
      await this.options.store.update((raw) => {
        signal.throwIfAborted()
        if ((!isDeepStrictEqual(flow.config?.providers[this.instanceId], this.options.getConfig().providers[this.instanceId]) || flow.config?.agent.model !== this.options.getConfig().agent.model) || (!grant && flow.host !== this.auth.getHost())) {
          throw new CopilotAuthError('cancelled')
        }
        if (grant) rollback = this.auth.persistGrant(grant, signal)
        return changeSelection(raw, input)
      }, signal)
      signal.throwIfAborted()
    } catch (error) {
      rollback?.()
      throw error
    }
    this.invalidate()
    return { provider: this.instanceId, model: flow.model, authMode: 'copilot', ready: true, hasApiKey: false, host: this.auth.getHost() }
  }

  private fail(flow: Flow, error: unknown): void {
    if (flow.status.state === 'expired') return
    const code = error instanceof CopilotAuthError ? error.code : undefined
    const state: LoginState = flow.controller.signal.aborted || code === 'cancelled' ? 'cancelled'
      : code === 'denied' || code === 'expired' ? code : 'error'
    this.finish(flow, {
      loginId: flow.status.loginId, state,
      ...(code ? { errorCode: code } : {}),
      ...(error instanceof CopilotAuthError && error.stage ? { errorStage: error.stage } : {}),
      ...(error instanceof CopilotAuthError && typeof error.httpStatus === 'number' && Number.isInteger(error.httpStatus) && error.httpStatus >= 400 && error.httpStatus <= 599 ? { httpStatus: error.httpStatus } : {}),
      message: error instanceof CopilotAuthError ? error.message : state === 'cancelled' ? 'Sign-in was cancelled.' : 'Sign-in could not be completed or saved. Try again.',
    })
    this.invalidate()
  }

  private finish(flow: Flow, status: LoginStatus): void {
    flow.status = { ...status, ...(flow.host ? { host: flow.host } : {}) }
    flow.retainUntil = this.now() + LOGIN_STATUS_TTL_MS
  }

  private prune(): void {
    const now = this.now()
    for (const [id, flow] of this.flows) {
      if (flow.status.state === 'pending' && now >= (flow.status.expiresAt ?? flow.createdAt + 90_000)) {
        flow.controller.abort()
        this.finish(flow, {
          loginId: flow.status.loginId, state: 'expired',
          message: 'The GitHub code expired. Start a new sign-in.',
        })
      }
      if (flow.status.state !== 'pending' && now >= flow.retainUntil) {
        this.flows.delete(id)
        if (this.active === flow) this.active = undefined
      }
    }
  }

  get(loginId: string): LoginStatus | undefined {
    this.prune()
    const status = this.flows.get(loginId)?.status
    return status ? { ...status } : undefined
  }

  cancel(loginId: string): LoginStatus {
    this.prune()
    const existing = this.flows.get(loginId)
    if (existing) {
      if (existing.status.state === 'pending') {
        existing.controller.abort()
        this.finish(existing, { loginId: existing.status.loginId, state: 'cancelled' })
      }
      return { ...existing.status }
    }
    const status: LoginStatus = { loginId, state: 'cancelled' }
    if (this.flows.size >= 128) throw new Error('Too many sign-in attempts.')
    this.flows.set(loginId, {
      status, model: '', createdAt: this.now(), retainUntil: this.now() + LOGIN_STATUS_TTL_MS,
      controller: new AbortController(), started: Promise.resolve(status),
    })
    return { ...status }
  }

  private cancelActive(): void {
    if (this.active?.status.state === 'pending') this.cancel(this.active.status.loginId)
  }

  async dispose(): Promise<void> {
    const config = this.options.getConfig()
    for (const [id] of Object.entries(config.providers)) if (providerType(config, id) === 'deepseek-account') this.accountAuth(id).cancel()
    await Promise.all([...this.children.values()].map(child => child.dispose()))
    clearInterval(this.cleanupTimer)
    this.shutdown.abort()
    this.cancelActive()
    await Promise.allSettled([...new Set(this.flows.values())].flatMap((flow) => [flow.started, flow.done]))
  }

  plugin(): GatewayPlugin {
    return (app) => {
      const account = (id: string | undefined) => {
        const config = this.options.getConfig()
        if (!id || !config.providers[id] || providerType(config, id) !== 'deepseek-account') throw new Error('Unknown DeepSeek Account instance')
        return this.accountAuth(id)
      }
      app.use('/api/provider/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
      app.use('/api/auth/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
      app.post('/api/provider/instances', async (c) => {
        const input = z.object({ provider: ProviderName.optional(), type: ProviderName, name: z.string().trim().min(1).max(100) }).strict().safeParse(await c.req.json().catch(() => null))
        if (!input.success) return c.json({ error: 'Invalid instance settings.' }, 400)
        if (input.data.type === 'copilot-v1') return c.json({ error: LEGACY_COPILOT_ERROR }, 400)
        try {
          let provider: string | undefined
          await this.options.store.update(raw => {
            provider = input.data.provider ?? this.allocateId(raw, input.data.type)
            const providers = { ...(raw.providers as Record<string, Record<string, unknown>> ?? {}) }
            const old = providers[provider]
            if (old && (old.type ?? provider) !== input.data.type) throw new Error('Provider type cannot change')
            providers[provider] = { ...old, type: input.data.type, name: input.data.name }
            return { ...raw, providers }
          }, c.req.raw.signal)
          this.invalidate()
          return c.json({ provider })
        } catch { return c.json({ error: 'Instance could not be saved.' }, 409) }
      })
      app.get('/api/provider/configured', (c) => c.json({ providers: this.configured() }))
      app.get('/api/provider/usage/:id', async (c) => {
        const id = ProviderName.safeParse(c.req.param('id'))
        return c.json(id.success ? await this.accountUsage(id.data, c.req.raw.signal) : unavailableUsage)
      })
      app.get('/api/provider/setup', async (c) => {
        const providerParam = c.req.query('provider')
        if (providerParam !== undefined) {
          const parsed = ProviderName.safeParse(providerParam)
          if (!parsed.success) return c.json({ error: 'Invalid provider identifier.' }, 400)
          return c.json(await this.status(c.req.query('refresh') === 'true', parsed.data))
        }
        return c.json(await this.status(c.req.query('refresh') === 'true'))
      })
      app.post('/api/provider/setup', async (c) => {
        const input = SetupRequest.safeParse(await c.req.json().catch(() => null))
        if (!input.success || (!input.data.model && !this.canSaveWithoutModel(input.data))) return c.json({ error: 'Invalid provider settings.' }, 400)
        try { return c.json(await this.save(input.data, c.req.raw.signal)) } catch {
          return c.json({ error: 'Provider settings could not be saved or activated.' }, 500)
        }
      })
      app.post('/api/deepseek-account/login', async (c) => {
        c.header('Cache-Control', 'no-store')
        try { return c.json(await account(c.req.query('provider')).start()) }
        catch { return c.json({ error: 'DeepSeek Account sign-in could not be initialized. Check service availability and third-party access.' }, 409) }
      })
      app.get('/api/deepseek-account/login/:id', (c) => {
        c.header('Cache-Control', 'no-store')
        try {
          const status = account(c.req.query('provider')).status(c.req.param('id'))
          return status ? c.json(status) : c.json({ error: 'Unknown account login' }, 404)
        } catch { return c.json({ error: 'Unknown account provider' }, 400) }
      })
      app.delete('/api/deepseek-account/login/:id', (c) => {
        c.header('Cache-Control', 'no-store')
        try { return c.json(account(c.req.query('provider')).cancel(c.req.param('id')) ?? { state: 'cancelled' }) }
        catch { return c.json({ error: 'Unknown account provider' }, 400) }
      })
      app.post('/api/deepseek-account/logout', async (c) => {
        c.header('Cache-Control', 'no-store')
        try { await account(c.req.query('provider')).logout(); this.invalidate(); return c.json({ authenticated: false }) }
        catch { return c.json({ error: 'DeepSeek Account credentials could not be removed' }, 500) }
      })
      app.get('/api/auth', async (c) => {
        c.header('Cache-Control', 'no-store')
        try {
          await this.instance(c.req.query('provider')).auth.getApiKey(this.shutdown.signal)
          return c.json({ authenticated: true, apiKeyValid: true })
        } catch { return c.json({ authenticated: false, apiKeyValid: false }) }
      })
      app.post('/api/auth/login', async (c) => {
        const input = LoginInput.safeParse(await c.req.json().catch(() => null))
        if (!input.success) return c.json({ error: 'Invalid sign-in request.' }, 400)
        try { return c.json(await this.instance(c.req.query('provider')).start(input.data.model, input.data.attemptId, c.req.raw.signal, input.data.reauthenticate, input.data.host)) } catch {
          return c.json({ error: 'Sign-in could not be started. Cancel the current attempt and try again.' }, 409)
        }
      })
      app.post('/api/auth/logout', async (c) => {
        try {
          await this.instance(c.req.query('provider')).removeConnection(c.req.raw.signal)
          this.invalidate()
          return c.json({ authenticated: false })
        } catch {
          return c.json({ error: 'Copilot credentials could not be removed. Check access to the application data directory and retry.' }, 500)
        }
      })
      app.get('/api/auth/login/:loginId', (c) => {
        const status = this.instance(c.req.query('provider')).get(c.req.param('loginId'))
        return status ? c.json(status) : c.json({ error: 'Unknown sign-in attempt.' }, 404)
      })
      app.delete('/api/auth/login/:loginId', (c) => {
        const id = AttemptId.safeParse(c.req.param('loginId'))
        if (!id.success) return c.json({ error: 'Invalid sign-in identifier.' }, 400)
        try { return c.json(this.instance(c.req.query('provider')).cancel(id.data)) } catch {
          return c.json({ error: 'Sign-in attempt limit reached.' }, 409)
        }
      })
    }
  }
}
