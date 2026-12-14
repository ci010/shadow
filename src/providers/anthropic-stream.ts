import type { LLMResponse, ToolCall } from './provider.ts'
import { emitDelta, sseEvents } from './streaming.ts'

type Block = {
  type: 'text' | 'thinking' | 'redacted_thinking' | 'tool_use'
  text: string
  id?: string
  name?: string
  input?: unknown
  json: string
  stopped: boolean
}

function parseJson(data: string): any {
  // Never include provider payloads (including private thinking) in parser errors.
  try { return JSON.parse(data) } catch { throw new Error('Invalid Messages stream JSON') }
}

export function validateMessageTools(calls: ToolCall[], stopReason: unknown) {
  if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') {
    throw new Error('Messages response truncated')
  }
  if (stopReason != null && (stopReason === 'tool_use') !== Boolean(calls.length)) {
    throw new Error('Incomplete Messages tool response')
  }
  const ids = new Set<string>()
  for (const { id, name, arguments: input } of calls) {
    if (typeof id !== 'string' || !id.trim() || ids.has(id) || typeof name !== 'string' || !name.trim() ||
      !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Malformed Messages tool call')
    ids.add(id)
  }
}

/** Both providers use the Messages protocol. Only DeepSeek needs thinking for history replay. */
export async function readMessagesStream(
  response: Response, model: string, signal: AbortSignal | undefined, provider: 'anthropic' | 'deepseek-account',
): Promise<LLMResponse> {
  const deepseek = provider === 'deepseek-account'
  const blocks = new Map<number, Block>()
  const result: LLMResponse = { content: null, toolCalls: [], model }
  let started = false
  let stopped = false
  let usage: Record<string, number> | undefined
  let stopReason: unknown
  let finalizing = false
  for await (const { event, data } of sseEvents(response, signal)) {
    const frame = parseJson(data)
    if (typeof frame?.type !== 'string' || (event && event !== frame.type)) throw new Error('Malformed Messages SSE event')
    if (frame.type === 'error' || frame.error) throw new Error('Messages stream reported an error')
    if (frame.type === 'ping') continue
    if (frame.type === 'message_start') {
      if (started || !frame.message || typeof frame.message !== 'object') throw new Error('Malformed Messages start')
      started = true
      if (typeof frame.message.model === 'string') result.model = frame.message.model
      usage = frame.message.usage
      continue
    }
    if (!started) throw new Error('Missing message_start')
    if (finalizing && frame.type !== 'message_delta' && frame.type !== 'message_stop') {
      throw new Error('Unexpected event during Messages finalization')
    }
    const index = frame.index
    if (frame.type === 'content_block_start') {
      if (!Number.isSafeInteger(index) || index < 0 || blocks.has(index) || blocks.size >= 1024) throw new Error('Malformed Messages block start')
      const block = frame.content_block
      if (!block || !['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(block.type) ||
        (block.type === 'text' && typeof block.text !== 'string') ||
        (block.type === 'thinking' && typeof block.thinking !== 'string')) throw new Error('Unsupported Messages content block')
      const text = block.type === 'text' ? block.text : deepseek && block.type === 'thinking' ? block.thinking : ''
      blocks.set(index, { type: block.type, text, id: block.id, name: block.name, input: block.input, json: '', stopped: false })
      if (block.type === 'text' && text) emitDelta({ type: 'text', text })
      if (block.type === 'tool_use' && typeof block.name === 'string') emitDelta({ type: 'tool', index, name: block.name })
    } else if (frame.type === 'content_block_delta') {
      const block = blocks.get(index)
      if (!block || block.stopped) throw new Error('Malformed Messages block delta')
      const delta = frame.delta
      if (delta?.type === 'text_delta' && block.type === 'text' && typeof delta.text === 'string') {
        block.text += delta.text
        if (delta.text) emitDelta({ type: 'text', text: delta.text })
      } else if (delta?.type === 'thinking_delta' && block.type === 'thinking' && typeof delta.thinking === 'string') {
        if (deepseek) block.text += delta.thinking
      } else if (delta?.type === 'input_json_delta' && block.type === 'tool_use' && typeof delta.partial_json === 'string') {
        block.json += delta.partial_json
        emitDelta({ type: 'tool', index, argumentsDelta: delta.partial_json })
      } else if (!(delta?.type === 'signature_delta' && block.type === 'thinking') &&
        !(delta?.type === 'citations_delta' && block.type === 'text')) throw new Error('Malformed Messages delta')
      if (block.text.length + block.json.length > 8 * 1024 * 1024) throw new Error('Messages output block too large')
    } else if (frame.type === 'content_block_stop') {
      const block = blocks.get(index)
      if (!block || block.stopped) throw new Error('Malformed Messages block stop')
      block.stopped = true
    } else if (frame.type === 'message_delta') {
      finalizing = true
      if (frame.usage) usage = { ...usage, ...frame.usage }
      const reason = frame.delta?.stop_reason
      if (stopReason != null && reason != null && reason !== stopReason) throw new Error('Conflicting Messages stop reasons')
      stopReason = reason ?? stopReason
    } else if (frame.type === 'message_stop') {
      if ([...blocks.values()].some(block => !block.stopped)) throw new Error('Incomplete Messages content block')
      stopped = true
      break
    } else throw new Error('Unsupported Messages SSE event')
  }
  signal?.throwIfAborted()
  if (!stopped) throw new Error('Messages stream ended before message_stop')
  const tools: number[] = []
  for (const [index, block] of [...blocks].sort(([a], [b]) => a - b)) {
    if (block.type === 'text') result.content = (result.content ?? '') + block.text
    if (deepseek && block.type === 'thinking') result.reasoningContent = (result.reasoningContent ?? '') + block.text
    if (block.type === 'tool_use') {
      tools.push(index)
      const input = block.json ? parseJson(block.json) : block.input
      result.toolCalls.push({ id: block.id!, name: block.name!, arguments: input })
    }
  }
  validateMessageTools(result.toolCalls, stopReason)
  if (usage || deepseek) {
    const count = (name: string) => {
      const value = usage?.[name]
      if (value === undefined) return 0
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('Malformed Messages usage')
      return value
    }
    const cachedTokens = count('cache_read_input_tokens')
    const cacheWriteTokens = count('cache_creation_input_tokens')
    const promptTokens = count('input_tokens') + cachedTokens + cacheWriteTokens
    const completionTokens = count('output_tokens')
    result.usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
      ...(deepseek ? { costIncomplete: true } : {}),
      ...(deepseek || usage?.cache_read_input_tokens != null ? { cachedTokens } : {}),
      ...(deepseek || usage?.cache_creation_input_tokens != null ? { cacheWriteTokens } : {}),
    }
  }
  // A provider may supply the entire input on block start instead of fragments.
  for (const [position, index] of tools.entries()) {
    if (!blocks.get(index)?.json) {
      emitDelta({ type: 'tool', index, argumentsDelta: JSON.stringify(result.toolCalls[position].arguments) })
    }
    emitDelta({ type: 'tool', index, done: true })
  }
  signal?.throwIfAborted()
  return result
}
