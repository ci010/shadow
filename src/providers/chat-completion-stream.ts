import { emitDelta, sseEvents } from './streaming.ts'

// Limit sparse indices and tiny frames in addition to the byte and per-event
// bounds enforced by the SSE reader.
const MAX_EVENTS = 200_000
const MAX_CALLS = 1024

type RecordValue = Record<string, unknown>
type Call = { id: string; function: { name: string; arguments: string } }
interface Choice {
  finished: boolean
  content: string
  reasoning_content: string
  reasoning_text?: string
  reasoning: string
  calls: Map<number, Call>
}

function invalid(reason: string): never {
  // Never echo SSE payloads, including JSON parser snippets or upstream errors.
  throw new Error(`Invalid Chat Completions stream: ${reason}`)
}

function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('expected object')
  return value as RecordValue
}

function text(value: unknown): string {
  if (value == null) return ''
  if (typeof value !== 'string') invalid('invalid delta')
  return value
}

function index(value: unknown, limit: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= limit) invalid('invalid index')
  return value
}

function parse(data: string): RecordValue {
  let result: unknown
  try { result = JSON.parse(data) } catch { invalid('invalid JSON') }
  return record(result)
}

export function streamedToolCall(raw: unknown, ids: Set<string>) {
  const call = record(raw)
  const fn = record(call.function)
  const id = text(call.id)
  const name = text(fn.name)
  if (!id.trim() || ids.has(id) || !name.trim()) invalid('invalid tool identity')
  ids.add(id)
  return { id, name, arguments: parse(text(fn.arguments)) }
}

export const chatToolIndex = (choice: number, call: number) => choice * MAX_CALLS + call

function appendCall(choice: Choice, choiceIndex: number, part: RecordValue) {
  const i = index(part.index, MAX_CALLS)
  if (part.type != null && part.type !== 'function') invalid('unsupported tool call')
  const call = choice.calls.get(i) ?? { id: '', function: { name: '', arguments: '' } }
  choice.calls.set(i, call)
  const id = text(part.id)
  if (id && call.id && id !== call.id) invalid('conflicting call id')
  if (id) call.id = id
  const fn = record(part.function ?? {})
  const name = text(fn.name)
  const args = text(fn.arguments)
  if (call.function.name.length + name.length > 1024) invalid('tool name too long')
  call.function.name += name
  call.function.arguments += args
  if (name || args) emitDelta({ type: 'tool', index: chatToolIndex(choiceIndex, i),
    ...(name ? { name: call.function.name } : {}), ...(args ? { argumentsDelta: args } : {}) })
}

function appendChoice(choices: Map<number, Choice>, part: RecordValue) {
  if (part.error != null) invalid('choice error')
  const i = index(part.index ?? 0, 16)
  const choice: Choice = choices.get(i) ?? {
    finished: false, content: '', reasoning_content: '', reasoning: '', calls: new Map(),
  }
  choices.set(i, choice)
  if (choice.finished) invalid('data after finish')
  const d = record(part.delta ?? {})
  const content = text(d.content)
  choice.content += content
  choice.reasoning_content += text(d.reasoning_content)
  if (d.reasoning_text != null) choice.reasoning_text = (choice.reasoning_text ?? '') + text(d.reasoning_text)
  if (typeof d.reasoning === 'string') choice.reasoning += d.reasoning
  // Raw reasoning is for the existing final-response / replay path only.
  if (typeof d.reasoning_summary === 'string' && d.reasoning_summary) emitDelta({ type: 'summary', text: d.reasoning_summary })
  if (Array.isArray(d.reasoning_details)) {
    for (const detail of d.reasoning_details) {
      if (detail?.type === 'reasoning.summary' && typeof detail.summary === 'string' && detail.summary) {
        emitDelta({ type: 'summary', text: detail.summary })
      }
    }
  }
  if (content) emitDelta({ type: 'text', text: content })
  if (d.tool_calls != null) {
    if (!Array.isArray(d.tool_calls)) invalid('invalid tool calls')
    for (const call of d.tool_calls) appendCall(choice, i, record(call))
  }
  if (part.finish_reason != null) {
    if (part.finish_reason !== 'stop' && part.finish_reason !== 'tool_calls') invalid('unsuccessful finish reason')
    if (part.finish_reason === 'tool_calls' && !choice.calls.size) invalid('missing tool calls')
    choice.finished = true
  }
}

/** Rebuild the same message shape consumed by the non-stream decoder. */
export async function chatCompletionStream(response: Response, signal?: AbortSignal) {
  const choices = new Map<number, Choice>()
  let model: string | undefined
  let usage: RecordValue | undefined
  let events = 0
  let done = false
  for await (const { event, data } of sseEvents(response, signal)) {
    signal?.throwIfAborted()
    if (++events > MAX_EVENTS) invalid('too many events')
    if (event === 'error') invalid('provider error')
    if (data.trim() === '[DONE]') { done = true; break }
    const chunk = parse(data)
    if (chunk.error != null || chunk.type === 'error') invalid('provider error')
    if (chunk.model != null) model = text(chunk.model)
    // include_usage adds a final choices: [] frame *after* finish_reason.
    if (chunk.usage != null) {
      const snapshot = record(chunk.usage)
      usage ??= {}
      for (const field of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_cache_hit_tokens', 'prompt_tokens_details']) {
        if (snapshot[field] != null) usage[field] = snapshot[field]
      }
    }
    if (chunk.choices == null && chunk.usage != null) continue
    if (!Array.isArray(chunk.choices)) invalid('missing choices')
    for (const part of chunk.choices) appendChoice(choices, record(part))
  }
  signal?.throwIfAborted()
  if (!done || !choices.size) invalid('truncated stream')
  if (usage) {
    const cached = usage.prompt_tokens_details == null ? usage.prompt_cache_hit_tokens
      : record(usage.prompt_tokens_details).cached_tokens ?? usage.prompt_cache_hit_tokens
    const counts = [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens]
    if (cached != null) counts.push(cached)
    if (counts.some(n => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)) invalid('invalid usage')
  }
  const messages = Array.from({ length: choices.size }, (_, i) => {
    const choice = choices.get(i)
    if (!choice?.finished) invalid('missing finish reason')
    const { calls, finished: _finished, ...message } = choice
    const tool_calls = Array.from({ length: calls.size }, (_, j) => {
      const call = calls.get(j)
      if (!call) invalid('missing tool index')
      return call
    })
    return { message: { ...message, tool_calls } }
  })
  return { model, usage, choices: messages }
}
