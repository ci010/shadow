import { coalescedRead, configResource } from './settings-resource.ts'
import { apiUrl } from './api-url.ts'
import { diagnosticFetch } from './frontend-network-log.ts'
import type { ResourceLivePool } from './live-resource-refresh.ts'
import { modelDisplayName, modelProvider, type ProviderInstanceLabel } from './model-selection.ts'
import { t } from './i18n.ts'
import { isRecord } from './folders-sidebar.ts'
import { projectJson } from './projects.ts'
import { isReasoningEffort } from '../../src/agent/llm-config.ts'
import type { ReasoningSettings } from './session-settings.ts'

export interface ProjectConfig {
  agent: Record<string, unknown> & { model: string; workspace: string; temperature: number }
  learning?: Record<string, unknown>
  [key: string]: unknown
}

export function parseProjectConfig(value: unknown): ProjectConfig {
  if (!isRecord(value) || !isRecord(value.agent) || typeof value.agent.model !== 'string'
    || typeof value.agent.workspace !== 'string' || typeof value.agent.temperature !== 'number'
    || !Number.isFinite(value.agent.temperature)
    || (value.agent.thinking !== undefined && (!isRecord(value.agent.thinking) || !['enabled', 'disabled'].includes(String(value.agent.thinking.type))))
    || (value.agent.reasoningEffort !== undefined && !isReasoningEffort(value.agent.reasoningEffort))
    || (value.learning !== undefined && (!isRecord(value.learning)
      || (value.learning.enabled !== undefined && typeof value.learning.enabled !== 'boolean')))) {
    throw new Error(t('Main returned invalid project settings. Refresh to retry.'))
  }
  return value as ProjectConfig
}

export function configReasoning(config: ProjectConfig): ReasoningSettings {
  return {
    contextWindow: typeof config.agent.contextWindow === "number" ? config.agent.contextWindow : undefined,
    thinking: isRecord(config.agent.thinking) ? { type: config.agent.thinking.type === 'enabled' ? 'enabled' : 'disabled' } : null,
    reasoningEffort: isReasoningEffort(config.agent.reasoningEffort) ? config.agent.reasoningEffort : null,
  }
}

export function mergeProjectSettings(config: ProjectConfig, section: 'agent' | 'learning', patch: Record<string, unknown>): ProjectConfig {
  const next = structuredClone(config)
  const allowed = section === 'agent' ? ['model', 'temperature', 'thinking', 'reasoningEffort']
    : ['enabled', 'reflectIntervalMs', 'encapsulateIntervalMs', 'soulIntervalMs']
  if (Object.keys(patch).some(key => !allowed.includes(key))) throw new Error(t('This setting is not project-owned.'))
  const target: Record<string, unknown> = { ...next[section] }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete target[key]
    else target[key] = value
  }
  return parseProjectConfig({ ...next, [section]: target })
}

export function createProjectSettingsClient(base: string, request: typeof fetch = fetch, pool?: ResourceLivePool) {
  const dispatch = diagnosticFetch(request)
  const load = async (signal?: AbortSignal) => parseProjectConfig(await projectJson(base, '/api/config', { signal, cache: 'no-store' }, dispatch))
  const shared = pool ? configResource(pool, base, request, load) : undefined
  return {
    invalidate: () => shared?.invalidate(),
    release: () => shared?.release(),
    subscribe(listener: (value: ProjectConfig | undefined) => void) {
      return shared?.subscribe(state => listener(state.value === undefined ? undefined : parseProjectConfig(state.value)))
    },
    load: (signal?: AbortSignal) => shared ? shared.read(signal).then(parseProjectConfig) : load(signal),
    async save(section: 'agent' | 'learning', patch: Record<string, unknown>, signal?: AbortSignal) {
      // The config endpoint replaces the document. Read immediately before merging
      // so a Models edit does not overwrite an earlier Bots/Learning edit.
      const current = await load(signal)
      const next = mergeProjectSettings(current, section, patch)
      try {
        return parseProjectConfig(await projectJson(base, '/api/config', { method: 'PATCH', body: JSON.stringify(next), signal }, request))
      } finally { shared?.invalidate() }
    },
    catalog: (signal?: AbortSignal) => readProjectModelCatalog(base, signal, request),
    async models(signal?: AbortSignal): Promise<string[]> {
      return (await this.catalog(signal)).models
    },
  }
}

export async function readProjectModelCatalog(base: string, signal?: AbortSignal, request: typeof fetch = fetch) {
  const result = await coalescedRead(request, apiUrl(base, '/api/models').toString(), signal => projectJson(base, '/api/models', { signal }, diagnosticFetch(request)), signal)
  return parseModelCatalog(result)
}

export async function fetchModelCatalog(base: string, request: typeof fetch, signal: AbortSignal) {
  return parseModelCatalog(await projectJson(base, '/api/models', { signal }, request))
}

function parseModelCatalog(result: unknown) {
  if (!isRecord(result) || !Array.isArray(result.models) || !result.models.every(model => typeof model === 'string')
    || (result.providers !== undefined && (!Array.isArray(result.providers) || !result.providers.every(item =>
      isRecord(item) && typeof item.id === 'string' && typeof item.type === 'string' && (item.name === undefined || typeof item.name === 'string'))))) {
    throw new Error(t('Main returned invalid models. Check App provider connections and retry.'))
  }
  const providers = (result.providers ?? []) as ProviderInstanceLabel[]
  const efforts = new Map<string, readonly string[]>()
  for (const info of Array.isArray(result.infos) ? result.infos : []) {
    if (!isRecord(info) || typeof info.id !== 'string' || !Array.isArray(info.reasoningEfforts)
      || !info.reasoningEfforts.every(value => typeof value === 'string')) continue
    const account = modelProvider(info.id)
    const provider = providers.find(item => item.id === account)
    // Both native DeepSeek adapters handle thinking.disabled separately from effort.
    const levels = info.reasoningEfforts.filter(value => value === 'none' || isReasoningEffort(value))
    if ((provider?.type === 'deepseek' || provider?.type === 'deepseek-account') && !levels.includes('none')) levels.push('none')
    efforts.set(info.id, levels)
    // Bare IDs route to the primary account even when other accounts list the same model.
    if (account && account === result.primaryProviderId) efforts.set(modelDisplayName(info.id), levels)
  }
  return { models: result.models as string[], providers, efforts }
}
