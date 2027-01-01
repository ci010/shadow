import { t } from './i18n.ts'
import { parseProviderUsage } from '../../src/shared/provider-usage.ts'
import { apiUrl } from './api-url.ts'
import { createUuid } from './uuid.ts'
import { normalizeCopilotHost, copilotVerificationUri } from '../../src/shared/copilot-host.ts'

export { normalizeCopilotHost } from '../../src/shared/copilot-host.ts'

export interface ProviderSetupStatus {
  host?: string
  provider: string
  type?: string
  name?: string
  model: string
  authMode: 'api-key' | 'copilot' | 'deepseek-account' | 'none'
  ready: boolean
  hasApiKey: boolean
  baseUrl?: string
  reason?: string
}

export interface ProviderSetupInput {
  provider?: string
  type?: string
  name?: string
  model?: string
  apiKey?: string
  baseUrl?: string
}

export interface ConfiguredProvider {
  host?: string
  provider: string
  type?: string
  name?: string
  authMode: ProviderSetupStatus['authMode']
  hasApiKey: boolean
  baseUrl?: string
  model?: string
  reason?: string
}

export const providerPresets = [
  { id: 'openai', name: 'OpenAI', model: 'gpt-4.1' },
  { id: 'anthropic', name: 'Anthropic', model: 'claude-sonnet-4-6' },
  { id: 'deepseek', name: 'DeepSeek', model: 'deepseek-flash' },
  { id: 'agnes', name: 'Agnes AI', model: 'agnes-3.0-flash' },
  { id: 'openrouter', name: 'OpenRouter', model: '' },
  { id: 'gemini', name: 'Google Gemini', model: 'gemini-2.5-pro' },
  { id: 'groq', name: 'Groq', model: 'llama-3.3-70b-versatile' },
]

export function providerDisplayName(provider: string): string {
  if (provider === 'deepseek-account') return 'DeepSeek Account'
  if (provider === 'copilot') return 'GitHub Copilot'
  if (provider === 'copilot-v2') return 'GitHub Copilot v2'
  return providerPresets.find(item => item.id === provider)?.name ?? provider
}

export function providerFailureMessage(kind: string): string {
  switch (kind) {
    case 'authentication': return t('The provider could not verify the credentials. Check the selected account, API key and endpoint in provider settings. Sign in again only if the credentials are invalid or expired.')
    case 'credentials-missing': return t('No provider credentials are available. Open provider settings to sign in or add an API key.')
    case 'credentials-expired': return t('The saved provider authorization has expired. Open provider settings to renew it.')
    case 'authorization': return t('The provider denied access to this request. Check model access, subscription, account host, SSO and organization policy. Signing in again may not resolve this.')
    case 'proxy': return t('The system proxy is unavailable. Check the proxy or PAC service, then continue. Signing in again will not fix this connection problem.')
    case 'network': return t('The model provider could not be reached. Check your connection and proxy, then continue.')
    case 'rate-limit': return t('The model provider rate limit was reached. Wait before continuing, or check your quota.')
    case 'unavailable': return t('The model provider is temporarily unavailable. Try again later or choose another provider.')
    case 'storage': return t('Provider credentials could not be read or saved. Check access to the application data directory.')
    default: return t('The model provider could not complete this request. Check the selected model and provider settings before continuing.')
  }
}

/** Policy, not an attempt receipt: recovery stores a safe category, not raw upstream errors. */
export function providerRetryGuidance(): string[] {
  return [
    t('Copilot 401: refresh the cached API key and retry once. Persistent authentication or access errors require checking the account and permissions.'),
    t('Connection failure before the request could be processed: retry up to 5 times with exponential backoff and jitter.'),
    t('Temporary 429 rate limit: honor Retry-After when available, with up to 5 retries and a 2-minute waiting budget. Quota or billing limits are not automatically retried.'),
    t('Transient HTTP 408 timeouts, 5xx server errors and interrupted connections/streams: retry up to 3 times with exponential backoff and jitter (honoring Retry-After when present).'),
    t('Recognized Copilot large-image 408 timeout: try up to 3 times with an independent short backoff.'),
    t('Unsupported models, invalid parameters or non-transient 4xx errors: stop for inspection rather than retrying.'),
  ]
}

export function copilotFailureMessage(code: string, stage?: string, httpStatus?: number): string {
  if (code === 'network' && typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599) return t('Authentication failed at {stage} with HTTP {status}. The server returned an error; this is not a connection timeout.', { stage: stage ?? 'authentication', status: httpStatus })
  if (code === 'denied' && stage === 'copilot_access') return t('GitHub authorization succeeded, but the Copilot access check was rejected. Check the selected account host, license, SSO and organization policy.')
  if (code === 'expired' && stage === 'copilot_access') return t('The saved Copilot authorization has expired. Sign in again to renew it.')
  if (code === 'denied' && stage === 'copilot_token') return t('GitHub authorization succeeded, but the Copilot token exchange was rejected. Check this account’s Copilot license, enterprise host, SSO and organization policy. This does not by itself prove the account has no Copilot access.')
  if (code === 'denied' && (stage === 'oauth_device' || stage === 'oauth_token')) return t('GitHub rejected the OAuth authorization. Check the authorization request and your enterprise OAuth policy, then retry.')
  switch (code) {
    case 'scope_missing': return t('GitHub did not grant the requested copilot scope. Start a new authorization and check enterprise OAuth policy. Shadow will not request broader permissions automatically.')
    case 'proxy': return providerFailureMessage('proxy')
    case 'network': return t('GitHub could not be reached. Check your connection and proxy, then retry. Your saved sign-in has not been removed.')
    case 'storage': return providerFailureMessage('storage')
    case 'missing': return t('Sign in to GitHub Copilot to continue.')
    case 'denied': return t('GitHub authorization was denied or this account has no Copilot access. Sign in with an eligible account.')
    case 'expired': return t('The device code expired. Start a new login to get another code.')
    case 'cancelled': return t('Login cancelled. You can try again.')
    default: return t('GitHub returned an invalid authentication response. Retry signing in.')
  }
}

export function parseConfiguredProviders(value: unknown): ConfiguredProvider[] {
  if (!isRecord(value) || !Array.isArray(value.providers)) {
    throw new Error(t('The backend returned an invalid provider list. Restart Main and retry.'))
  }
  const names = new Set<string>()
  return value.providers.map((item: unknown) => {
    if (!isRecord(item) || typeof item.provider !== 'string' || !item.provider
      || (item.reason !== undefined && typeof item.reason !== 'string')
      || (item.type !== undefined && typeof item.type !== 'string')
      || (item.name !== undefined && typeof item.name !== 'string')
      || names.has(item.provider) || typeof item.hasApiKey !== 'boolean'
      || !['api-key', 'copilot', 'deepseek-account', 'none'].includes(String(item.authMode))
      || (item.host !== undefined && (item.authMode !== 'copilot' || !isCopilotHost(item.host)))
      || (item.model !== undefined && typeof item.model !== 'string')
      || (item.baseUrl !== undefined && typeof item.baseUrl !== 'string')) {
      throw new Error(t('The backend returned an invalid provider list. Restart Main and retry.'))
    }
    names.add(item.provider)
    return {
      provider: item.provider,
      ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
      ...(typeof item.type === 'string' ? { type: item.type } : {}),
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(item.host !== undefined ? { host: normalizeCopilotHost(item.host) } : {}),
      hasApiKey: item.hasApiKey,
      authMode: item.authMode as ConfiguredProvider['authMode'],
      ...(typeof item.model === 'string' ? { model: item.model } : {}),
      ...(typeof item.baseUrl === 'string' ? { baseUrl: item.baseUrl } : {}),
    }
  })
}

export type LoginState = 'pending' | 'succeeded' | 'denied' | 'expired' | 'cancelled' | 'error'
export interface DeviceLogin {
  host?: string
  loginId: string
  state: LoginState
  userCode?: string
  verificationUri?: string
  expiresAt?: number
  intervalMs?: number
  errorStage?: 'oauth_device' | 'oauth_token' | 'copilot_token' | 'copilot_access'
  httpStatus?: number
  errorCode?: string
}

export const COPILOT_VERIFICATION_URL = copilotVerificationUri('github.com')

function isCopilotHost(value: unknown): boolean {
  try { normalizeCopilotHost(value); return true }
  catch { return false }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseProviderSetup(value: unknown): ProviderSetupStatus {
  if (!isRecord(value) || typeof value.provider !== 'string' || typeof value.model !== 'string'
    || (value.type !== undefined && typeof value.type !== 'string')
    || (value.name !== undefined && typeof value.name !== 'string')
    || typeof value.ready !== 'boolean' || typeof value.hasApiKey !== 'boolean'
    || !['api-key', 'copilot', 'deepseek-account', 'none'].includes(String(value.authMode))
    || (value.host !== undefined && (value.authMode !== 'copilot' || !isCopilotHost(value.host)))
    || (value.baseUrl !== undefined && typeof value.baseUrl !== 'string')
    || (value.reason !== undefined && typeof value.reason !== 'string')) {
    throw new Error(t('The backend returned an invalid provider status. Restart Main and retry.'))
  }
  return {
    provider: value.provider,
    ...(typeof value.type === 'string' ? { type: value.type } : {}),
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
    ...(value.host !== undefined ? { host: normalizeCopilotHost(value.host) } : {}),
    model: value.model,
    ready: value.ready,
    hasApiKey: value.hasApiKey,
    authMode: value.authMode as ProviderSetupStatus['authMode'],
    baseUrl: value.baseUrl as string | undefined,
    reason: value.reason as string | undefined,
  }
}

export function parseDeviceLogin(value: unknown): DeviceLogin {
  if (!isRecord(value) || typeof value.loginId !== 'string' || !/^[\w-]{1,100}$/.test(value.loginId)
    || !['pending', 'succeeded', 'denied', 'expired', 'cancelled', 'error'].includes(String(value.state))
    || !isCopilotHost(value.host)) {
    throw new Error(t('The backend returned an invalid login status. Please retry.'))
  }
  if (value.state === 'pending' && (
    typeof value.userCode !== 'string' || !/^[A-Za-z0-9-]{4,32}$/.test(value.userCode)
    || value.verificationUri !== copilotVerificationUri(normalizeCopilotHost(value.host))
    || typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt)
    || typeof value.intervalMs !== 'number' || !Number.isFinite(value.intervalMs) || value.intervalMs < 1000
  )) {
    throw new Error(t('The backend returned an invalid GitHub device code. Please retry.'))
  }
  return {
    loginId: value.loginId,
    ...(value.host !== undefined ? { host: normalizeCopilotHost(value.host) } : {}),
    state: value.state as LoginState,
    ...(['oauth_device', 'oauth_token', 'copilot_token', 'copilot_access'].includes(String(value.errorStage))
      ? { errorStage: value.errorStage as DeviceLogin['errorStage'] } : {}),
    ...(typeof value.httpStatus === 'number' && Number.isInteger(value.httpStatus) && value.httpStatus >= 400 && value.httpStatus <= 599 ? { httpStatus: value.httpStatus } : {}),
    ...(typeof value.errorCode === 'string' && ['missing', 'denied', 'expired', 'cancelled', 'network', 'proxy', 'invalid', 'storage', 'scope_missing'].includes(value.errorCode)
      ? { errorCode: value.errorCode } : {}),
    ...(value.state === 'pending' ? {
      userCode: value.userCode as string,
      verificationUri: value.verificationUri as string,
      expiresAt: value.expiresAt as number,
      intervalMs: value.intervalMs as number,
    } : {}),
  }
}

export class ProviderRequestError extends Error {
  constructor(readonly status: number) {
    super(status === 401 || status === 403
      ? t('Credentials were not accepted. Reconfigure this provider or sign in again.')
      : status === 400
        ? t('Check the provider, model, base URL and API key, then retry.')
        : t('Cannot reach the provider setup service. Check Main and your network, then retry.'))
  }
}

export function createProviderSetupClient(apiBase: string, request: typeof fetch = fetch, instance?: () => string) {
  async function json(path: string, init?: RequestInit): Promise<unknown> {
    if (instance && path.startsWith('/api/auth')) path += `?provider=${encodeURIComponent(instance())}`
    let response: Response
    try {
      response = await request(apiUrl(apiBase, path).toString(), {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
        headers: { 'Content-Type': 'application/json', ...init?.headers },
      })
    } catch (error) {
      if (init?.signal?.aborted) throw error
      throw new ProviderRequestError(0)
    }
    if (!response.ok) throw new ProviderRequestError(response.status)
    try { return await response.json() }
    catch { throw new ProviderRequestError(502) }
  }
  return {
    async instance(provider: string, type: string, name: string) {
      const result = await json('/api/provider/instances', { method: 'POST', body: JSON.stringify({ provider: provider || undefined, type, name }) })
      if (provider) return provider
      if (!isRecord(result) || typeof result.provider !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(result.provider)) throw new ProviderRequestError(502)
      return result.provider
    },
    async configured(signal?: AbortSignal) {
      return parseConfiguredProviders(await json('/api/provider/configured', { signal }))
    },
    async usage(provider: string, signal?: AbortSignal) {
      return parseProviderUsage(await json(`/api/provider/usage/${encodeURIComponent(provider)}`, { signal }))
    },
    async status(signal?: AbortSignal, refresh = false, provider?: string) {
      const params = new URLSearchParams()
      if (refresh) params.set('refresh', 'true')
      if (provider) params.set('provider', provider)
      const query = params.toString()
      return parseProviderSetup(await json(`/api/provider/setup${query ? `?${query}` : ''}`, { signal }))
    },
    async save(input: ProviderSetupInput) {
      return parseProviderSetup(await json('/api/provider/setup', {
        method: 'POST', body: JSON.stringify(input),
      }))
    },
    async start(model?: string, attemptId?: string, signal?: AbortSignal, host?: string) {
      const selectedHost = normalizeCopilotHost(host)
      const login = parseDeviceLogin(await json('/api/auth/login', {
        method: 'POST', body: JSON.stringify({ model, attemptId, reauthenticate: true, host: selectedHost }), signal,
      }))
      if (normalizeCopilotHost(login.host) !== selectedHost) throw new Error(t('The login host changed. Please retry.'))
      if (attemptId && login.loginId !== attemptId) throw new Error(t('The login attempt changed. Please retry.'))
      return login
    },
    async poll(loginId: string, signal?: AbortSignal) {
      const login = parseDeviceLogin(await json(`/api/auth/login/${encodeURIComponent(loginId)}`, { signal }))
      if (login.loginId !== loginId) throw new Error(t('The login attempt changed. Please retry.'))
      return login
    },
    async cancel(loginId: string) {
      await json(`/api/auth/login/${encodeURIComponent(loginId)}`, { method: 'DELETE', keepalive: true })
    },
    async signOut() {
      const result = await json('/api/auth/logout', { method: 'POST' })
      if (!isRecord(result) || result.authenticated !== false) {
        throw new Error(t('Sign-out could not be confirmed. Retry before leaving this device.'))
      }
    },
  }
}

export type ProviderSetupClient = ReturnType<typeof createProviderSetupClient>
export type LoginView = { state: LoginState | 'idle' | 'starting' | 'cancelling'; login?: DeviceLogin; error?: string }
type Schedule = (callback: () => void, delay: number) => () => void

export function createDeviceLoginController(
  client: Pick<ProviderSetupClient, 'start' | 'poll' | 'cancel'>,
  changed: (view: LoginView) => void,
  schedule: Schedule = (callback, delay) => {
    const timer = setTimeout(callback, delay)
    return () => clearTimeout(timer)
  },
  createId: () => string = createUuid,
) {
  let generation = 0
  let view: LoginView = { state: 'idle' }
  let unschedule: (() => void) | undefined
  let pollController: AbortController | undefined
  let startController: AbortController | undefined
  let activeId: string | undefined
  let selectedHost = 'github.com'
  let cancellation: Promise<void> | undefined
  const update = (next: LoginView) => { view = next; changed(next) }
  const clear = () => {
    unschedule?.()
    unschedule = undefined
    pollController?.abort()
  }
  async function poll(login: DeviceLogin, current: number) {
    pollController = new AbortController()
    try {
      const next = await client.poll(login.loginId, pollController.signal)
      if (current !== generation) return
      if (normalizeCopilotHost(next.host) !== selectedHost) throw new Error('Login host changed')
      accept(next, current)
    } catch {
      if (current !== generation) return
      await cancel()
      if (view.state !== 'error') {
        update({ state: 'error', error: t('Login status could not be refreshed. Check your connection and retry.') })
      }
    }
  }
  function accept(login: DeviceLogin, current: number) {
    update({ state: login.state, login,
      ...(login.errorCode ? { error: copilotFailureMessage(login.errorCode, login.errorStage, login.httpStatus) } : {}) })
    if (login.state !== 'pending') activeId = undefined
    if (login.state === 'pending') {
      // GitHub polling is owned by Main; this timer only refreshes its safe status.
      unschedule = schedule(() => { void poll(login, current) }, Math.min(login.intervalMs ?? 2000, 5000))
    }
  }
  async function start(model?: string, host: string = selectedHost) {
    if (view.state === 'pending' || view.state === 'starting' || view.state === 'cancelling') return
    selectedHost = normalizeCopilotHost(host)
    clear()
    const current = ++generation
    const attemptId = createId()
    activeId = attemptId
    const requestController = new AbortController()
    startController = requestController
    update({ state: 'starting' })
    try {
      const login = await client.start(model, attemptId, requestController.signal, selectedHost)
      if (current === generation) accept(login, current)
    } catch {
      if (current === generation) {
        await cancel()
        if (view.state !== 'error') update({ state: 'error', error: t('Could not start GitHub login. Check your connection and retry.') })
      }
    } finally {
      if (startController === requestController) startController = undefined
    }
  }
  function cancel(): Promise<void> {
    if (cancellation) return cancellation
    const login = view.login
    const id = activeId
    const active = view.state === 'pending' || view.state === 'starting'
    ++generation
    clear()
    startController?.abort()
    if (!active) return Promise.resolve()
    update({ state: 'cancelling', login })
    cancellation = (async () => {
      try {
        // Main remembers pre-cancelled IDs, even if DELETE arrives before POST.
        if (id) await client.cancel(id)
        activeId = undefined
        update({ state: 'cancelled' })
      } catch {
        update({ state: 'error', error: t('Could not confirm cancellation. The device code will expire; check your connection before retrying.') })
      } finally {
        cancellation = undefined
      }
    })()
    return cancellation
  }
  return { start, cancel }
}
