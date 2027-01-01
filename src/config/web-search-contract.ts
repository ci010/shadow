import { z } from 'zod'

export const WEB_SEARCH_KEY_PROVIDERS = ['firecrawl', 'brave', 'exa', 'tavily'] as const
export const WEB_SEARCH_PROVIDERS = [...WEB_SEARCH_KEY_PROVIDERS, 'deepseek'] as const
export type WebSearchProvider = typeof WEB_SEARCH_PROVIDERS[number]
export const WebSearchSelectionSchema = z.enum(['auto', ...WEB_SEARCH_PROVIDERS])
export type WebSearchSelection = z.infer<typeof WebSearchSelectionSchema>
export const WEB_SEARCH_KEY_FIELDS = ['firecrawlApiKey', 'braveApiKey', 'exaApiKey', 'tavilyApiKey'] as const
export const WEB_SEARCH_FIELDS = ['webSearchProvider', ...WEB_SEARCH_KEY_FIELDS] as const
export const WEB_SEARCH_KEYS = {
  firecrawl: 'firecrawlApiKey', brave: 'braveApiKey', exa: 'exaApiKey', tavily: 'tavilyApiKey',
} as const

export type WebSearchConfig = {
  webSearchProvider?: WebSearchSelection
} & Partial<Record<typeof WEB_SEARCH_KEY_FIELDS[number], string>>

const apiKey = z.string().trim().min(1).max(4096)
export const WebSearchPatchSchema = z.object({
  provider: WebSearchSelectionSchema.optional(),
  apiKeys: z.object({
    firecrawl: apiKey.nullable().optional(),
    brave: apiKey.nullable().optional(),
    exa: apiKey.nullable().optional(),
    tavily: apiKey.nullable().optional(),
  }).strict().optional(),
}).strict()
export type WebSearchPatch = z.infer<typeof WebSearchPatchSchema>

export interface WebSearchStatus {
  provider: WebSearchSelection
  effectiveProvider: WebSearchProvider
  ready: boolean
  keys: Record<typeof WEB_SEARCH_KEY_PROVIDERS[number], boolean>
  deepseek: { ready: boolean; providerId?: string }
}
