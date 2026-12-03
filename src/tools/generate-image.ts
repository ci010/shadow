import type { Config } from '../config/schema.ts'
import type { CopilotAuthenticator } from '../providers/copilot.ts'
import { DEFAULT_COPILOT_IMAGE_MODEL, generateCopilotImage } from '../providers/copilot-images.ts'
import { isCopilotProviderType, providerType } from '../providers/factory.ts'
import { generateOpenRouterImage } from '../providers/openrouter-images.ts'
import { isDirectOwnerTurn } from '../sessions/owner-policy.ts'
import { parseYieldAnswer, type YieldRequest } from '../sessions/yield-contract.ts'
import type { YieldManager } from '../sessions/yield.ts'
import type { ExecutionContext } from './context.ts'
import type { Tool, ToolResult } from './tool.ts'

const APPROVE = 'Generate one image (may incur charges)'
const DECLINE = 'Do not generate'
const DEFAULT_OPENROUTER_MODEL = 'bytedance-seed/seedream-4.5'

type ResolvedTarget =
  | { kind: 'openrouter'; label: 'OpenRouter'; model: string; key: string }
  | { kind: 'copilot'; label: 'Copilot'; model: string; auth: CopilotAuthenticator; revision: number }

export function createGenerateImageTool(options: {
  providers: () => Config['providers']
  copilotAuth?: CopilotAuthenticator
  ownerSession: (context: ExecutionContext) => boolean
  askOwner: YieldManager['askOwner']
  send?: typeof fetch
}): Tool<ToolResult> {
  return {
    name: 'generate_image',
    description: 'Generate one image attachment using saved OpenRouter or GitHub Copilot credentials. Only call when the owner explicitly requests image generation in private Web chat. A fresh owner confirmation is required before the paid request. The image model is independent of the chat model.',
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
          return { target: { kind: 'copilot', label: 'Copilot', model, auth, revision: auth.getRevision() } }
        }
        return { error: 'Error: connect an OpenRouter provider with a saved API key and the official endpoint, or sign in to GitHub Copilot, before generating images.' }
      }

      const initial = resolveTarget()
      if (!initial.target) return initial.error!
      const target = initial.target
      const question = `Send this exact prompt to ${target.label} to generate one image? ${target.label} may charge provider instance ${provider} using model ${target.model}.\n\n${prompt}`
      let opened: YieldRequest | undefined
      const outcome = await options.askOwner(context.sessionId, {
        independent: true, question, options: [APPROVE, DECLINE], defaultOption: DECLINE,
      }, context.signal, 5 * 60_000, request => {
        if (!request.ownerOnly || request.sessionId !== context.sessionId || request.recipient.kind !== 'user' ||
          request.recipient.sessionId !== context.sessionId || request.origin?.physicalId !== context.physicalSessionId ||
          request.question !== question || request.options.length !== 2 || request.options[0] !== APPROVE ||
          request.options[1] !== DECLINE || request.defaultOption !== DECLINE || !request.deadline) {
          throw new Error('Image confirmation could not be bound to this owner session.')
        }
        opened = request
      })
      context.signal.throwIfAborted()
      if (!opened || !('answeredBy' in outcome)) return 'Blocked: generation was not approved; no request was sent.'
      const answer = parseYieldAnswer(outcome, opened)
      if (!authorized() || answer.answeredBy !== 'user' || answer.custom || answer.option !== APPROVE || !answer.reference ||
        Date.parse(answer.answeredAt) < Date.parse(opened.createdAt) || Date.parse(answer.answeredAt) > Date.parse(opened.deadline!)) {
        return 'Blocked: generation was not approved; no request was sent.'
      }
      const current = resolveTarget().target
      if (!current || current.kind !== target.kind ||
        (target.kind === 'openrouter' && current.kind === 'openrouter' && current.key !== target.key) ||
        (target.kind === 'copilot' && current.kind === 'copilot' && current.revision !== target.revision)) {
        return `Blocked: the ${target.label} connection changed. A new confirmation is required.`
      }
      if (target.kind === 'copilot') {
        const token = await target.auth.getApiKey(context.signal)
        if (target.auth.getRevision() !== target.revision) {
          return 'Blocked: the Copilot connection changed. A new confirmation is required.'
        }
        const image = await generateCopilotImage(target.auth.getApiBase(), token, target.model, prompt, context.signal, options.send)
        return { content: [{ type: 'text', text: 'Generated one image with Copilot. The image is attached to this tool result.' }, image] }
      }
      const image = await generateOpenRouterImage(target.key, target.model, prompt, context.signal, options.send)
      return { content: [{ type: 'text', text: 'Generated one image with OpenRouter. The image is attached to this tool result.' }, image] }
    },
  }
}
