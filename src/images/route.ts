import type { Config } from '../config/schema.ts'
import { parseModelSpec } from '../providers/aggregated.ts'
import { copilotImageModels, type CopilotAuthenticator } from '../providers/copilot.ts'
import { DEFAULT_COPILOT_IMAGE_MODEL, editCopilotImage, generateCopilotImage } from '../providers/copilot-images.ts'
import { isCopilotProviderType, providerType } from '../providers/factory.ts'
import type { ImageUsage } from '../providers/image-request.ts'
import { generateOpenRouterImage } from '../providers/openrouter-images.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { ImageInputError } from './store.ts'

export interface ImageOptions {
  providers: () => Config['providers']
  copilotAuth?: CopilotAuthenticator
  ownerSession: (context: ExecutionContext) => boolean
  sessionDirectory: (id: string) => string
  primaryProvider?: () => string
  send?: typeof fetch
}

type Source = { bytes: Buffer; mime: string }
export function imageRoute(options: ImageOptions, context: ExecutionContext, requested: {
  provider?: string; model?: string; prompt: string; source?: Source
}) {
  const { prompt, source } = requested
  const providers = options.providers()
  const chat = parseModelSpec(context.model ?? '').provider ?? options.primaryProvider?.()
  function candidate(provider: string) {
    if (!Object.hasOwn(providers, provider) || providers[provider].disabled) return
    const type = providerType({ providers }, provider)
    if (type === 'openrouter') {
      const { baseUrl, apiKey } = providers[provider]
      const model = requested.model ?? 'bytedance-seed/seedream-4.5'
      if (source || !/^[\w.-]+\/[\w.:-]+$/.test(model) || !apiKey?.trim() ||
        (baseUrl && baseUrl.replace(/\/+$/, '') !== 'https://openrouter.ai/api/v1')) return
      return { provider, model, limit: 2000, send: (usage: (value: ImageUsage) => void) =>
        generateOpenRouterImage(apiKey.trim(), model, prompt, context.signal, options.send, usage) }
    }
    if (!isCopilotProviderType(type) || !options.copilotAuth) return
    let auth: CopilotAuthenticator
    try { auth = options.copilotAuth.forInstance(provider) } catch { return }
    if (!auth.hasValidApiKey()) return
    const catalog = copilotImageModels(auth)
    const capable = catalog?.filter(m => source ? m.edit : m.generate)
    const model = requested.model ?? capable?.find(m => m.id === DEFAULT_COPILOT_IMAGE_MODEL)?.id ?? capable?.[0]?.id ?? DEFAULT_COPILOT_IMAGE_MODEL
    const info = capable?.find(m => m.id === model)
    if (!/^[\w.:-]+$/.test(model) || (catalog && !info) || (!catalog && source && model !== DEFAULT_COPILOT_IMAGE_MODEL)) return
    return { provider, model, limit: Math.min(info?.maxPromptTokens ?? 32000, 32000), send: async (usage: (value: ImageUsage) => void) => {
      const token = await auth.getApiKey(context.signal)
      return source ? editCopilotImage(auth.getApiBase(), token, model, prompt, source, context.signal, options.send, usage)
        : generateCopilotImage(auth.getApiBase(), token, model, prompt, context.signal, options.send, usage)
    } }
  }
  // Never silently redirect an existing session or a private upload to another account.
  const chatType = chat && Object.hasOwn(providers, chat) ? providerType({ providers }, chat) : ''
  const fixed = requested.provider ?? (source || isCopilotProviderType(chatType) || chatType === 'openrouter' ? chat : undefined)
  if (source && !fixed) throw new ImageInputError('Specify a Copilot provider before uploading a source image.')
  const available = fixed ? [candidate(fixed)] : Object.keys(providers).map(candidate).filter(Boolean)
  if (available.length > 1) throw new ImageInputError('Multiple image accounts are available. Specify provider.')
  const target = available[0]
  if (!target) {
    if (fixed && Object.hasOwn(providers, fixed) && isCopilotProviderType(providerType({ providers }, fixed))) {
      throw new ImageInputError('Check image model access or sign in to GitHub Copilot for this account.')
    }
    if (source) throw new ImageInputError('Editing requires an edit-capable Copilot account. Specify provider; no image was sent.')
    throw new ImageInputError('Check model and provider: connect OpenRouter with a saved API key and the official endpoint, or sign in to GitHub Copilot.')
  }
  // Bytes are a conservative upper bound for byte-level BPE, not a token count.
  const characters = providerType({ providers }, target.provider) === 'openrouter'
  if ((characters ? prompt.length : Buffer.byteLength(prompt)) > target.limit) {
    throw new ImageInputError(`Combined prompt exceeds the local safety budget (${target.limit} ${characters ? 'characters' : 'UTF-8 bytes'}).`)
  }
  return target
}
