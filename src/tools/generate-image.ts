import type { Config } from '../config/schema.ts'
import type { CopilotAuthenticator } from '../providers/copilot.ts'
import { DEFAULT_COPILOT_IMAGE_MODEL, generateCopilotImage } from '../providers/copilot-images.ts'
import { isCopilotProviderType, providerType } from '../providers/factory.ts'
import { generateOpenRouterImage } from '../providers/openrouter-images.ts'
import { isDirectOwnerTurn } from '../sessions/owner-policy.ts'
import type { ExecutionContext } from './context.ts'
import type { Tool, ToolResult } from './tool.ts'

const DEFAULT_OPENROUTER_MODEL = 'bytedance-seed/seedream-4.5'

type ResolvedTarget =
  | { kind: 'openrouter'; label: 'OpenRouter'; model: string; key: string }
  | { kind: 'copilot'; label: 'Copilot'; model: string; auth: CopilotAuthenticator }

export function createGenerateImageTool(options: {
  providers: () => Config['providers']
  copilotAuth?: CopilotAuthenticator
  ownerSession: (context: ExecutionContext) => boolean
  send?: typeof fetch
}): Tool<ToolResult> {
  return {
    name: 'generate_image',
    description: 'Generate one image attachment using saved OpenRouter or GitHub Copilot credentials. Only call when the owner explicitly requests image generation in private Web chat. The image model is independent of the chat model.',
    parameters: { type: 'object', additionalProperties: false, required: ['prompt'], properties: {
      prompt: { type: 'string', description: 'Exact image prompt to send to the provider (up to 2,000 characters).' },
      model: { type: 'string', description: `Image model ID; defaults to ${DEFAULT_OPENROUTER_MODEL} for OpenRouter or ${DEFAULT_COPILOT_IMAGE_MODEL} for Copilot.` },
      provider: { type: 'string', description: 'Saved OpenRouter or Copilot provider instance; defaults to openrouter.' },
    } },
    async execute(args, context) {
      const authorized = () => isDirectOwnerTurn(context) && options.ownerSession(context) &&
        !context.remoteWorkdir && !context.layerfsWorkdir && !context.scriptInvocation && !context.javascriptInvocation &&
        !context.recoveringToolCall
      if (!authorized()) return 'Blocked: image generation requires a new owner message in a local private Web session.'
      context.signal.throwIfAborted()
      const { prompt, model: rawModel, provider = 'openrouter' } = args
      if (Object.keys(args).some(key => !['prompt', 'model', 'provider'].includes(key)) ||
        typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000 ||
        (rawModel !== undefined && (typeof rawModel !== 'string' || rawModel.length > 160)) ||
        typeof provider !== 'string' || !/^[\w.-]{1,100}$/.test(provider)) return 'Error: invalid image prompt, model, or provider.'

      const resolveTarget = (): { target?: ResolvedTarget; error?: string } => {
        const providers = options.providers()
        const type = Object.hasOwn(providers, provider) ? providerType({ providers }, provider) : undefined
        if (type === 'openrouter') {
          const model = rawModel ?? DEFAULT_OPENROUTER_MODEL
          if (!/^[\w.-]+\/[\w.:-]+$/.test(model)) return { error: 'Error: invalid image prompt, model, or provider.' }
          const instance = providers[provider]
          if (instance.baseUrl && instance.baseUrl.replace(/\/+$/, '') !== 'https://openrouter.ai/api/v1') {
            return { error: 'Error: connect an OpenRouter provider with a saved API key and the official endpoint before generating images.' }
          }
          const key = instance.apiKey?.trim() || undefined
          if (!key) return { error: 'Error: connect an OpenRouter provider with a saved API key and the official endpoint before generating images.' }
          return { target: { kind: 'openrouter', label: 'OpenRouter', model, key } }
        }
        if (type && isCopilotProviderType(type)) {
          const model = rawModel ?? DEFAULT_COPILOT_IMAGE_MODEL
          if (!/^[\w.:-]+$/.test(model)) return { error: 'Error: invalid image prompt, model, or provider.' }
          if (!options.copilotAuth) return { error: 'Error: sign in to GitHub Copilot before generating images.' }
          let auth: CopilotAuthenticator
          try {
            auth = options.copilotAuth.forInstance(provider)
          } catch {
            return { error: 'Error: invalid image prompt, model, or provider.' }
          }
          if (!auth.hasValidApiKey()) return { error: 'Error: sign in to GitHub Copilot before generating images.' }
          return { target: { kind: 'copilot', label: 'Copilot', model, auth } }
        }
        return { error: 'Error: connect an OpenRouter provider with a saved API key and the official endpoint, or sign in to GitHub Copilot, before generating images.' }
      }

      const resolved = resolveTarget()
      if (!resolved.target) return resolved.error!
      const target = resolved.target
      if (target.kind === 'copilot') {
        const token = await target.auth.getApiKey(context.signal)
        const image = await generateCopilotImage(target.auth.getApiBase(), token, target.model, prompt, context.signal, options.send)
        return { content: [{ type: 'text', text: 'Generated one image with Copilot. The image is attached to this tool result.' }, image] }
      }
      const image = await generateOpenRouterImage(target.key, target.model, prompt, context.signal, options.send)
      return { content: [{ type: 'text', text: 'Generated one image with OpenRouter. The image is attached to this tool result.' }, image] }
    },
  }
}
