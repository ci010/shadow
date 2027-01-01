import type { LlmRuntimeConfig } from '../agent/llm-config.ts'
import type { ChatMessage, LLMProviderOptions, LLMResponse } from '../providers/provider.ts'
import { isRuntimeContextEvent } from './runtime-context-contract.ts'

// This role is deliberately not a reduced tool list in the General loop. Its
// input is a bounded transcript and its sole output is a plain text answer.
const instructions = `You are Shadow Realtime, a conversational voice assistant. Answer briefly and directly in the speaker's language. Each user message is a speech transcript; only the first metadata block identifies its sender. If recognition is ambiguous, ask one short clarifying question. You cannot see the screen, use tools, attach files, or perform actions. Never claim an action was taken. For requests requiring action, ask the speaker to switch to regular chat.`

/** A retry/continue must not promote voice text to a tool-capable request,
 * including after restart and a trailing provider-failure event. */
export function lastRealtimeMode(history: readonly ChatMessage[]): 'desktop' | 'voice' | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!
    if (!isRuntimeContextEvent(message)) return message.realtimeDesktop ? 'desktop' : message.realtime ? 'voice' : undefined
  }
}

export function isRealtimeReplay(history: readonly ChatMessage[]): boolean {
  return lastRealtimeMode(history) !== undefined
}

function transcript(message: ChatMessage): string | undefined {
  if (!message.realtime || message.realtimeDesktop || message.tool_calls?.length) return
  if (message.role === 'assistant') return typeof message.content === 'string' ? message.content : undefined
  if (message.role !== 'user' || !Array.isArray(message.content) || message.content.length !== 2) return
  const [sender, text] = message.content
  if (sender?.type === 'text' && text?.type === 'text') return sender.text + '\n' + text.text
}

export function realtimeRequest(history: readonly ChatMessage[], llm: LlmRuntimeConfig) {
  const messages: ChatMessage[] = []
  let remaining = 12_000
  // At most six earlier complete exchanges, without tool history, uploaded
  // media, opaque provider state, or a partial user instruction. Never cross a
  // normal conversation boundary. Retrying a completed answer replaces it in
  // this view only; the durable log is append-only.
  let answer: string | undefined
  for (let i = history.length - 1; i >= 0 && messages.length < 13; i--) {
    const message = history[i]!
    if (isRuntimeContextEvent(message)) continue
    const text = transcript(message)
    if (!text) break
    if (message.role === 'assistant') {
      if (messages.length) answer ??= text
      continue
    }
    if (messages.length && !answer) break
    remaining -= text.length + (answer?.length ?? 0)
    if (remaining < 0) break
    if (answer) messages.unshift({ role: 'assistant', content: answer })
    // Preserve the separate sender block for Web input delivery tracking.
    messages.unshift({ role: 'user', content: message.content })
    answer = undefined
  }
  if (!messages.length) throw new Error('Missing or oversized realtime transcript. Please speak again.')
  messages.unshift({ role: 'system', content: instructions })
  return { messages, options: realtimeOptions(llm) }
}

export function realtimeOptions(llm: LlmRuntimeConfig): LLMProviderOptions {
  return { model: llm.model, temperature: 0, thinking: { type: 'disabled' }, maxTokens: Math.min(llm.maxTokens ?? 2048, 2048) }
}

export function realtimeAnswer(response: LLMResponse): string {
  const content = response.content?.trim()
  // These display directives create attachment or ordinary follow-up actions.
  // This runtime never issues them, even through a text-only provider.
  if (response.toolCalls.length || !content || /MEDIA:|\[file:|OPTION:/u.test(content)) {
    throw new Error('Realtime requires a text answer without tools or attachments.')
  }
  return content
}
