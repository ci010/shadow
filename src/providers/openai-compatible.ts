import { observeResponseMode } from './request-meter.ts'
import { httpFailure } from './http-failure.ts'
import { prepareRequestBody } from './request-body.ts'
import { withProviderRetry, providerRetryScope } from './retry.ts'
import type { ToolDefinition } from '../tools/tool-definition.ts'
import { isGptModel, type ReasoningEffort, type ThinkingConfig } from '../agent/llm-config.ts'
import { spanAttributes } from '../otel/tracing.ts'
import type {
  ChatMessage,
  LLMProvider,
  LLMProviderOptions,
  LLMResponse,
  ToolCall,
} from './provider.ts'
import { providerTransportFailure } from './provider.ts'
import { chatCompletionStream, chatToolIndex, streamedToolCall } from './chat-completion-stream.ts'
import { boundedJson, emitDelta, streamRequested } from './streaming.ts'
import { chatCompletionImages } from './tool-images.ts'

// ---------------------------------------------------------------------------
//  Outbound message sanitization
// ---------------------------------------------------------------------------

/**
 * Strip fields that must never be echoed back to the provider.
 *
 * - `reasoning_text` / `reasoning` are *display-only* narration (Copilot,
 *   OpenAI o-series). Some providers reject them; all of them ignore them
 *   and they only inflate the prompt.
 * - `reasoning_content` (DeepSeek) is intentionally preserved \u2014 DeepSeek
 *   requires it on the next turn to maintain thinking-mode continuity.
 * - `usage`, `timestamp`, and `responseContext` are local bookkeeping.
 */
function sanitizeOutboundMessages(messages: ChatMessage[]): unknown[] {
  return chatCompletionImages(messages).map((msg) => {
    const { video_sources: _sources, video_refs: _refs, video_round: _round, video_output: _output,
      reasoning_text: _rt, provider_state: _ps, usage: _u, timestamp: _ts, realtime: _voice, realtimeDesktop: _desktop, responseContext: _rc, ...rest } = msg
    return rest
  })
}

// ---------------------------------------------------------------------------
//  Shared fetch-based chat completion for any OpenAI-compatible API
// ---------------------------------------------------------------------------

/**
 * Perform a chat completion request against an OpenAI-compatible endpoint.
 *
 * This single function replaces the per-provider OpenAI SDK wrappers and is
 * reused by both `OpenAICompatibleProvider` and `CopilotProvider`.
 */
export async function openaiChat(params: {
  url: string
  apiKey: string
  headers?: Record<string, string>
  model: string
  messages: ChatMessage[]
  tools: ToolDefinition[]
  maxTokens?: number
  temperature?: number
  providerName?: string
  requestCompression?: 'gzip'
  signal?: AbortSignal
  thinking?: ThinkingConfig
  reasoningEffort?: ReasoningEffort
}): Promise<LLMResponse> {
  spanAttributes({
    'llm.provider': params.providerName ?? 'unknown',
    'llm.model': params.model,
    'llm.input_messages': params.messages.length,
    'llm.input_tools': params.tools.length,
  })

  const stream = streamRequested()
  const body: Record<string, unknown> = {
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    model: params.model,
    messages: sanitizeOutboundMessages(params.providerName === 'agnes'
      // Agnes documents thinking requests, but no Chat reasoning replay contract.
      ? params.messages.map(({ reasoning_content: _reasoning, ...message }) => message)
      : params.messages),
    ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
  }

  if (params.maxTokens !== undefined) {
    body.max_tokens = params.maxTokens
  }

  if (params.tools.length > 0) {
    body.tools = params.tools
  }

  const thinkingDisabled = params.thinking?.type === 'disabled'
  const gpt = isGptModel(params.model)
  const openaiThinkingDisabled = thinkingDisabled &&
    (gpt || params.providerName === 'openai' || params.providerName === 'copilot')
  if (params.providerName === 'agnes') {
    body.chat_template_kwargs = { enable_thinking: !thinkingDisabled }
  }
  if (params.thinking && params.providerName !== 'agnes' && !gpt && !openaiThinkingDisabled) {
    body.thinking = params.thinking
  }
  // Native OpenAI uses effort for opt-out; other compatible APIs retain their thinking switch.
  if (openaiThinkingDisabled) {
    body.reasoning_effort = 'none'
  } else if (params.reasoningEffort && !thinkingDisabled && params.providerName !== 'agnes') {
    body.reasoning_effort = params.reasoningEffort
  }

  const prepared = await prepareRequestBody(body, params.requestCompression, params.signal)
  console.debug(`Calling LLM`)

  return withProviderRetry(async () => {
    let phase: 'connect' | 'response' = 'connect'
    try {
      const res = await fetch(params.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${params.apiKey}`,
          ...params.headers,
          ...prepared.headers,
        },
        body: prepared.body,
        signal: params.signal,
      })
      phase = 'response'

      if (!res.ok) throw await httpFailure(res, params.providerName ?? 'LLM', params.model, params.signal, prepared.stats)

      const sse = stream && /^text\/event-stream(?:;|$)/i.test(res.headers.get('content-type') ?? '')
      observeResponseMode(sse ? 'stream' : 'nonstream')
      const json = (sse ? await chatCompletionStream(res, params.signal)
        : stream ? await boundedJson(res, params.signal) : await res.json()) as any
      if (stream && (json?.error != null || !Array.isArray(json?.choices) || !json.choices.length)) {
        throw new Error('Invalid Chat Completions response')
      }
      const ids = new Set<string>()

      const contentParts: string[] = []
      const allToolCalls: ToolCall[] = []
      let reasoningContent: string | null = null
      let reasoningText: string | null = null

      for (const choice of json.choices ?? []) {
        if (stream && (!choice?.message || choice.error != null ||
          (choice.finish_reason != null && !['stop', 'tool_calls'].includes(choice.finish_reason)) ||
          (choice.finish_reason === 'tool_calls' && !choice.message.tool_calls?.length))) {
          throw new Error('Incomplete Chat Completions response')
        }
        if (choice.message?.content) {
          contentParts.push(choice.message.content)
        }
        // Round-trippable reasoning (DeepSeek/OpenRouter)
        const msg = choice.message ?? {}
        if (msg.reasoning_content) {
          if (params.providerName === 'agnes') reasoningText = msg.reasoning_content
          else reasoningContent = msg.reasoning_content
        }
        // Display-only reasoning narration (Copilot `reasoning_text`,
        // OpenAI o-series `reasoning`). Must NOT be echoed back to the
        // provider — we drop it before the next request.
        const text = msg.reasoning_text ??
          (typeof msg.reasoning === 'string' ? msg.reasoning : null)
        if (text) {
          reasoningText = text
        }
        if (choice.message?.tool_calls) {
          for (const tc of choice.message.tool_calls as any[]) {
            allToolCalls.push(stream ? streamedToolCall(tc, ids) : {
              id: tc.id,
              name: tc.function.name,
              arguments: JSON.parse(tc.function.arguments || '{}'),
            })
          }
        }
      }

      if (sse) {
        // Publish completion only once every call and the full stream validated.
        for (const [i, choice] of json.choices.entries()) {
          for (const [j, call] of choice.message.tool_calls.entries()) {
            emitDelta({ type: 'tool', index: chatToolIndex(i, j), name: call.function.name, done: true })
          }
        }
      }
      params.signal?.throwIfAborted()
      return {
        content: contentParts.length > 0 ? contentParts.join('\n') : null,
        reasoningContent,
        reasoningText,
        toolCalls: allToolCalls,
        model: json.model ?? params.model,
        usage: json.usage
          ? {
            promptTokens: json.usage.prompt_tokens,
            completionTokens: json.usage.completion_tokens,
            totalTokens: json.usage.total_tokens,
            ...((json.usage.prompt_tokens_details?.cached_tokens ?? json.usage.prompt_cache_hit_tokens) != null
              ? { cachedTokens: json.usage.prompt_tokens_details?.cached_tokens ?? json.usage.prompt_cache_hit_tokens } : {}),
          }
          : undefined,
      }
    } catch (err) {
      // Preserve the shared bounded transport policy. Parser failures are not
      // transport failures, and each retried attempt starts a fresh preview.
      throw providerTransportFailure(err, phase, params.signal)
    }
  }, params.signal, { scope: providerRetryScope(params.url, params.apiKey), provider: params.providerName, model: params.model })
}

// ---------------------------------------------------------------------------
//  Generic provider for any OpenAI-compatible API
// ---------------------------------------------------------------------------

/**
 * A single provider class that handles OpenAI, DeepSeek, Gemini, Groq,
 * OpenRouter, and any other OpenAI-compatible endpoint. No SDK needed.
 */
export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string
  private _modelsCache: string[] | null = null
  private _modelsCacheTime = 0

  constructor(
    name: string,
    protected apiKey: string,
    protected baseURL: string,
    protected defaultModel: string,
  ) {
    this.name = name
  }

  chat(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options: LLMProviderOptions,
  ): Promise<LLMResponse> {
    const base = this.baseURL.replace(/\/+$/, '')
    return openaiChat({
      url: `${base}/chat/completions`,
      apiKey: this.apiKey,
      model: options.model,
      messages,
      tools,
      maxTokens: options.maxTokens,
      temperature: options.temperature ?? 0.7,
      providerName: this.name,
      signal: options.signal,
      thinking: options.thinking,
      reasoningEffort: options.reasoningEffort,
    })
  }

  async listModels(): Promise<string[]> {
    const CACHE_TTL = 5 * 60_000 // 5 minutes
    if (this._modelsCache && Date.now() - this._modelsCacheTime < CACHE_TTL) {
      return this._modelsCache
    }
    try {
      const base = this.baseURL.replace(/\/+$/, '')
      const res = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${this.apiKey}` },
      })
      if (!res.ok) {
        console.warn(
          `[${this.name}] /v1/models returned ${res.status}, falling back to default`,
        )
        return [this.defaultModel]
      }
      const json = (await res.json()) as any
      const data: { id: string }[] = json.data ?? []
      const ids = data.map((m) => m.id).sort()
      if (ids.length === 0) return [this.defaultModel]
      this._modelsCache = ids
      this._modelsCacheTime = Date.now()
      return ids
    } catch (err) {
      console.warn(
        `[${this.name}] Failed to fetch /v1/models: ${
          err instanceof Error ? err.message : err
        }`,
      )
      return [this.defaultModel]
    }
  }
}
