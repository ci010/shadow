/** Shared message data. No provider operations, registry or host media capabilities. */
export interface VideoSource {
  id: string
  path: string
  revision?: string
  workspace?: string
  device: 'main' | 'child'
  nodeId?: string
  workdirId?: string
  cwd?: string
}

export type ResponsesOutputAnnotation =
  | { type: 'file_citation'; file_id: string; filename: string; index: number }
  | { type: 'url_citation'; start_index: number; end_index: number; url: string; title: string }
  | { type: 'container_file_citation'; container_id: string; file_id: string; filename: string; start_index: number; end_index: number }
  | { type: 'file_path'; file_id: string; index: number }

/** Supported completed Responses items, retained in their original output order. */
export type ResponsesOutputItem =
  | {
    type: 'reasoning'
    id?: string
    status?: 'completed'
    encrypted_content?: string | null
    summary: Array<{ type: 'summary_text'; text: string }>
    /** DeepSeek replays plain-text reasoning rather than encrypted state. */
    content?: Array<{ type: 'reasoning_text'; text: string }>
  }
  | {
    type: 'message'
    id: string
    role: 'assistant'
    status: 'completed'
    phase?: 'commentary' | 'final_answer' | null
    content: Array<
      | { type: 'output_text'; text: string; annotations: ResponsesOutputAnnotation[] }
      | { type: 'refusal'; refusal: string }
    >
  }
  | {
    type: 'web_search_call'
    id: string
    status: 'completed' | 'failed'
    action: Record<string, unknown>
    [extension: string]: unknown
  }
  | {
    type: 'function_call'
    id?: string
    status?: 'completed'
    call_id: string
    name: string
    arguments: string
  }

/** Provider-only stateless Responses continuity, scoped to its issuing provider/model. */
export interface ResponsesProviderState {
  provider: 'copilot' | 'deepseek'
  model: string
  reasoning: Array<{
    type: 'reasoning'
    id?: string
    encrypted_content: string
    summary: Array<{ type: 'summary_text'; text: string }>
  }>
  /** Authoritative ordered replay; older records may contain only reasoning. */
  outputItems?: ResponsesOutputItem[]
}

export interface UsageCost {
  amount: number
  currency: 'USD' | 'CNY' | 'AI_CREDITS'
}

export interface LLMResponseUsage {
  costs?: UsageCost[]
  costIncomplete?: boolean
  /** Cache-read input tokens; absent when not reported. */
  cachedTokens?: number
  /** Cache-write input tokens, included in promptTokens; absent when not reported. */
  cacheWriteTokens?: number
  /** Input tokens covered by cache reports in a partial aggregate; omitted for complete reports. */
  cacheReportedPromptTokens?: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/**
 * A text content part in a multimodal message.
 */
export interface TextContentPart {
  type: 'text'
  text: string
}

/**
 * An image content part in a multimodal message.
 * `url` may be an https URL or a base64 data URI (`data:image/...;base64,...`).
 */
export interface ImageContentPart {
  type: 'image_url'
  /** Local persisted display metadata, stripped before inference; never a provider wire field. */
  displayOnly?: boolean
  /** Verified again against this session's private uploads on original download. Never sent to providers. */
  originalUpload?: { name: string; sha256: string }
  image_url: {
    url: string
    /** Level of detail sent to the model. Defaults to 'auto'. */
    detail?: 'auto' | 'low' | 'high'
  }
}

/** Union of all supported content part types. */
export type ContentPart = TextContentPart | ImageContentPart

/**
 * Message in the conversation (OpenAI-compatible shape).
 */
export interface ChatMessage {
  /** Local source descriptors never go on the wire. IDs alone grant no decoder access. */
  video_sources?: VideoSource[]
  video_refs?: string[]
  /** Upstream output items are stored once, with the first native operation. */
  video_round?: { callId: string, items: unknown[], index: number }
  /** Projected from a paired native tool result; never stringify as message text. */
  video_output?: unknown
  role: 'system' | 'user' | 'assistant' | 'tool'
  /**
   * Plain string content for text-only messages, or an array of content parts
   * for multimodal messages (text + images). Use `null` for assistant messages
   * that contain only tool calls.
   */
  content: string | ContentPart[] | null
  /** For assistant messages with tool calls */
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  /** For tool-result messages */
  tool_call_id?: string
  name?: string
  /** Token usage for this LLM call. Only present on assistant messages loaded from history. */
  usage?: LLMResponseUsage
  reasoning_text?: string | null
  /** Chain-of-thought reasoning from thinking models (e.g. DeepSeek). */
  reasoning_content?: string | null
  /** Provider-only continuation data, never a chat-completions message field. */
  provider_state?: ResponsesProviderState
  /** Timestamp from session log. Only present on messages loaded from history. */
  timestamp?: string
  /** Local realtime markers, never sent to a provider. Desktop turns are never replayable. */
  realtime?: true
  realtimeDesktop?: true
  /** Local conversational display provenance; never sent as a provider message field. */
  responseContext?: import('../sessions/response-context-contract.ts').ResponseContext
}
