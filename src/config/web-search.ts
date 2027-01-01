import { resolveDeepSeekSearch, type SearchProviders } from './deepseek-search.ts'
import {
  WEB_SEARCH_FIELDS, WEB_SEARCH_KEY_PROVIDERS, WEB_SEARCH_KEYS,
  type WebSearchConfig, type WebSearchProvider, type WebSearchStatus,
} from './web-search-contract.ts'

export * from './web-search-contract.ts'

export function resolveWebSearchProvider(config: WebSearchConfig, providers: SearchProviders = {}): WebSearchProvider {
  if (config.webSearchProvider && config.webSearchProvider !== 'auto') return config.webSearchProvider
  return WEB_SEARCH_KEY_PROVIDERS.find(provider => !!config[WEB_SEARCH_KEYS[provider]]?.trim())
    ?? (resolveDeepSeekSearch(providers) ? 'deepseek' : 'firecrawl')
}

export function webSearchStatus(config: WebSearchConfig, providers: SearchProviders = {}): WebSearchStatus {
  const effectiveProvider = resolveWebSearchProvider(config, providers)
  const keys = {
    firecrawl: !!config.firecrawlApiKey?.trim(),
    brave: !!config.braveApiKey?.trim(),
    exa: !!config.exaApiKey?.trim(),
    tavily: !!config.tavilyApiKey?.trim(),
  }
  const deepseek = resolveDeepSeekSearch(providers)
  return {
    deepseek: deepseek ? { ready: true, providerId: deepseek.providerId } : { ready: false },
    provider: config.webSearchProvider ?? 'auto', effectiveProvider,
    ready: effectiveProvider === 'firecrawl' || (effectiveProvider === 'deepseek' ? !!deepseek : keys[effectiveProvider]), keys,
  }
}

export function withoutWebSearchConfig(tools: Record<string, unknown>): Record<string, unknown> {
  const owned = { ...tools }
  for (const field of WEB_SEARCH_FIELDS) delete owned[field]
  return owned
}

export function sharedWebSearchConfig(tools: WebSearchConfig): WebSearchConfig {
  return Object.fromEntries(WEB_SEARCH_FIELDS
    .filter(field => tools[field] !== undefined)
    .map(field => [field, tools[field]]))
}
