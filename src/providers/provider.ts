import type { ReasoningEffort, ThinkingConfig } from '../agent/llm-config.ts'
import type { ToolDefinition } from '../tools/tool-definition.ts'
import type { ChatMessage, ContentPart, LLMResponseUsage, ResponsesProviderState } from './message-contract.ts'
import type { ProviderFailureKind } from './failure-contract.ts'

export type {
  ChatMessage, ContentPart, ImageContentPart, LLMResponseUsage, ResponsesOutputAnnotation,
  ResponsesOutputItem, ResponsesProviderState, TextContentPart, UsageCost,
} from './message-contract.ts'
export { providerFailureKinds, type ProviderFailureKind } from './failure-contract.ts'

/**
 * A single tool call request from the LLM.
 */
export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

/**
 * Structured response from an LLM provider.
 */
export interface LLMResponse {
  /** Text content (may be empty if only tool calls). */
  content: string | null
  /**
   * Round-trippable chain-of-thought. Sent back to the provider on the next
   * turn (DeepSeek requires this for thinking-mode continuity).
   */
  reasoningContent?: string | null
  /**
   * Display-only reasoning narration (e.g. Copilot `reasoning_text`,
   * OpenAI `reasoning`). Must NOT be sent back to the provider — some
   * providers reject or ignore it, and it bloats the prompt.
   */
  reasoningText?: string | null
  providerState?: ResponsesProviderState
  /** Tool calls requested by the model. */
  toolCalls: ToolCall[]
  /** Final request only, when usage aggregates several native media rounds. */
  contextUsage?: LLMResponseUsage
  /** Actual model name returned by the provider, if available. */
  model?: string
  /** Usage stats. */
  usage?: LLMResponseUsage
}

/** A handler is a one-shot capability, not a name registered for function calls.
 * The provider keeps ownership of opaque wire IDs, order and serialization. */
export interface NativeOperation {
  call: ToolCall
  round?: NonNullable<ChatMessage['video_round']>
  execute(): Promise<{ summary: Record<string, unknown>, output?: unknown }>
}
export type NativeDispatch = (operation: NativeOperation) => Promise<void>

export interface LLMProviderOptions {
  /** Host-bound readers for projected video references and standalone audio. */
  nativeMedia?: readonly import('./native-media.ts').NativeMedia[]
  /** Only the host may dispatch capability-bound native operations. */
  dispatchNativeTool?: NativeDispatch
  /** Recheck execution authority before dispatch, including retries after decoding. */
  assertNativeMediaCurrent?: () => void
  /** Reserve a continuation before the next client video request. */
  onNativeMediaRound?: () => void
  model: string
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  /** DeepSeek thinking mode toggle */
  thinking?: ThinkingConfig
  /** DeepSeek reasoning effort level */
  reasoningEffort?: ReasoningEffort
}

/**
 * Metadata describing a single model exposed by a provider. Used to populate
 * the model selector in the web UI (vision support, context window, …).
 */
export interface ModelInfo {
  /** Model identifier (may be suffixed with `@provider` by the aggregator). */
  id: string
  /** Human-friendly display name, if the provider supplies one. */
  name?: string
  /** False hides a model from pickers without discarding its routing capabilities. */
  selectable?: boolean
  /** Whether the model accepts image input. */
  vision?: boolean
  /** Maximum context window in tokens, if known. */
  contextWindow?: number
  /** Maximum generated output tokens, if documented by the provider. */
  maxOutputTokens?: number
  /** Explicit API paths advertised by the provider; absent for legacy metadata. */
  supportedEndpoints?: string[]
  reasoningEfforts?: string[]
}

/**
 * Abstract LLM provider. Each vendor gets a dedicated implementation.
 */
export interface LLMProvider {
  readonly name: string

  chat(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options: LLMProviderOptions,
  ): Promise<LLMResponse>

  /**
   * Return the list of model IDs this provider supports.
   * Used by the debug API to populate model selectors in the observer UI.
   */
  listModels(): string[] | Promise<string[]>

  /**
   * Optionally return richer metadata (vision, context window, …) for each
   * supported model. Providers that don't implement this fall back to
   * {@link listModels}.
   */
  listModelInfos?(): Promise<ModelInfo[]>
}

// ---------------------------------------------------------------------------
//  Utility
// ---------------------------------------------------------------------------

/**
 * Thrown when the LLM provider rejects the request because the prompt exceeds
 * its token limit (e.g. Copilot's `model_max_prompt_tokens_exceeded`).
 * Catching this allows the agent loop to trigger a forced handoff and retry.
 */
export class TokenLimitExceededError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TokenLimitExceededError'
  }
}

export interface ProviderRequestStats {
  bodyBytes: number
  wireBodyBytes: number
  contentEncoding: 'gzip' | 'identity'
  imageCount: number
  imageBase64Bytes: number
}

export class ProviderHttpError extends Error {
  readonly provider?: string
  readonly requestStats?: ProviderRequestStats
  timeoutAttempts?: number
  timeoutRetryExhausted?: boolean
  readonly retryAfter?: string | null
  readonly rejectedRequest: boolean
  constructor(readonly status: number, message: string, readonly code?: string,
    metadata?: { retryAfter?: string | null; rejectedRequest?: boolean; provider?: string; requestStats?: ProviderRequestStats }) {
    super(message)
    this.name = 'ProviderHttpError'
    this.provider = metadata?.provider
    this.requestStats = metadata?.requestStats
    this.retryAfter = metadata?.retryAfter
    // Only adapters observing a non-success HTTP response may authorize replay.
    this.rejectedRequest = metadata?.rejectedRequest === true
  }

}

/** Only definitively rejected large Copilot image requests authorize timeout replay. */
export function isImageRequestTimeout(error: unknown): error is ProviderHttpError {
  return error instanceof ProviderHttpError && error.status === 408
    && error.rejectedRequest === true && error.provider === 'copilot'
    && (error.requestStats?.imageCount ?? 0) > 0
    && (error.requestStats?.wireBodyBytes ?? 0) >= 1024 * 1024
}

/** Request-size rejections can be recovered by compacting session context.
 * Use structured provider errors, never response-body/message matching (413 may
 * be emitted by a proxy with an HTML or empty body).
 */
export function isContextSizeError(error: unknown): boolean {
  return error instanceof TokenLimitExceededError
    || error instanceof ProviderHttpError && error.status === 413
}

/** Public failure categories never carry response bodies, credentials or proxy addresses. */
export function providerFailureKind(error: unknown): ProviderFailureKind {
  let cause = error
  for (let depth = 0; depth < 6 && cause instanceof Error; depth++) {
    const code = 'code' in cause ? cause.code : undefined
    if (code === 'SYSTEM_PROXY_UNAVAILABLE') return 'proxy'
    if (cause.name === 'CopilotAuthError') {
      if (code === 'proxy' || code === 'network' || code === 'storage') return code
      if (code === 'missing') return 'credentials-missing'
      if (code === 'expired') return 'credentials-expired'
      if (code === 'scope_missing') return 'authorization'
      if (code === 'denied') return 'httpStatus' in cause && cause.httpStatus === 401 ? 'authentication' : 'authorization'
    }
    if (cause instanceof ProviderHttpError) {
      if (cause.status === 401) return 'authentication'
      if (cause.status === 403) return 'authorization'
      if (cause.status === 429) return 'rate-limit'
      if (cause.status >= 500) return 'unavailable'
    }
    cause = cause.cause
  }
  if (error instanceof ProviderTransportError || error instanceof Error
    && (error.name === 'TimeoutError' || error instanceof TypeError && error.message === 'fetch failed')) return 'network'
  return 'request'
}

const transportCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])
const beforeConnectionCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])

export class ProviderTransportError extends Error {
  readonly mayHaveBeenProcessed: boolean
  constructor(readonly phase: 'connect' | 'response', readonly code?: string, cause?: unknown) {
    const uncertain = phase === 'response' || !code || !beforeConnectionCodes.has(code)
    super(`LLM ${phase === 'response' ? 'response interrupted before completion' : 'connection failed'}${code ? ` (${code})` : ''}. ` +
      (uncertain ? 'The request may have been processed or billed; it was not automatically replayed. ' : '') +
      'No incomplete tool calls were dispatched. Inspect existing work before explicitly continuing.', { cause })
    this.name = 'ProviderTransportError'
    this.mayHaveBeenProcessed = uncertain
  }
}

export function providerTransportFailure(error: unknown, phase: 'connect' | 'response', signal?: AbortSignal): unknown {
  signal?.throwIfAborted()
  if (error instanceof ProviderTransportError) return error
  let current = error
  for (let depth = 0; current instanceof Error && depth < 4; depth++, current = current.cause) {
    if ('code' in current && typeof current.code === 'string' && transportCodes.has(current.code)) {
      return new ProviderTransportError(phase, current.code, error)
    }
  }
  return error instanceof TypeError && /^(fetch failed|terminated)$/.test(error.message)
    ? new ProviderTransportError(phase, undefined, error) : error
}

/**
 * Extract a plain text string from a message's `content` field, regardless of
 * whether it is a plain string, an array of `ContentPart`s, or `null`.
 * Text parts are joined; image parts are represented as `[image]`.
 */
export function contentText(
  content: string | ContentPart[] | null | undefined,
): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  return content
    .map((p) => (p.type === 'text' ? p.text : '[image]'))
    .join('')
}
