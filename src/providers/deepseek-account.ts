import { measureProviderAttempt, observeResponseMode } from './request-meter.ts'
import type { ChatMessage, LLMProvider, LLMProviderOptions, LLMResponse } from './provider.ts'
import { readMessagesStream } from './anthropic-stream.ts'
import { ProviderHttpError } from './provider.ts'
import type { ToolDefinition } from '../tools/tool-definition.ts'
import { DEEPSEEK_INFERENCE, type DeepSeekAccountAuth } from './deepseek-account-auth.ts'

/** Text/tool Messages subset. Images fail explicitly rather than being silently lost. */
export function deepseekAccountRequest(messages: ChatMessage[], tools: ToolDefinition[], options: LLMProviderOptions): Record<string, unknown> {
  const text = (content: ChatMessage['content']): string => {
    if (!Array.isArray(content)) return content ?? ''
    if (content.some(part => part.type !== 'text')) throw new Error('DeepSeek Account currently supports text and tools only')
    return content.map(part => part.type === 'text' ? part.text : '').join('')
  }
  const converted: Array<{ role: string; content: Record<string, unknown>[] }> = []
  const system: string[] = []
  const pending = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'system') { system.push(text(msg.content)); continue }
    const content: Record<string, unknown>[] = []
    if (msg.role === 'tool') {
      if (!msg.tool_call_id || !pending.delete(msg.tool_call_id)) throw new Error('DeepSeek Account tool result has no matching call')
      content.push({ type: 'tool_result', tool_use_id: msg.tool_call_id, content: text(msg.content) })
    } else {
      if (pending.size) throw new Error('DeepSeek Account tool calls need immediate results')
      if (msg.role === 'assistant' && msg.reasoning_content) content.push({ type: 'thinking', thinking: msg.reasoning_content })
      const value = text(msg.content)
      if (value) content.push({ type: 'text', text: value })
      for (const call of msg.tool_calls ?? []) {
        const input: unknown = JSON.parse(call.function.arguments)
        if (!input || typeof input !== 'object' || Array.isArray(input) || pending.has(call.id)) throw new Error('Invalid DeepSeek Account tool arguments')
        content.push({ type: 'tool_use', id: call.id, name: call.function.name, input })
        pending.add(call.id)
      }
    }
    const role = msg.role === 'assistant' ? 'assistant' : 'user'
    if (content.length) {
      const previous = converted.at(-1)
      if (previous?.role === role) previous.content.push(...content)
      else converted.push({ role, content })
    }
  }
  if (pending.size) throw new Error('DeepSeek Account history ends with unresolved tools')
  // Shadow's shared default is medium; map its aliases just like the API-key route.
  const effort = options.reasoningEffort === 'medium' || options.reasoningEffort === 'xhigh'
    ? 'high' : options.reasoningEffort ?? 'high'
  if (!['low', 'high', 'max'].includes(effort)) throw new Error(`DeepSeek Account does not support reasoning effort ${effort}`)
  const thinking = options.thinking?.type ?? 'enabled'
  return {
    model: options.model, stream: true, messages: converted, max_tokens: options.maxTokens ?? 8192,
    thinking: { type: thinking }, ...(thinking === 'enabled' ? { output_config: { effort } } : {}),
    ...(system.length ? { system: system.join('\n\n') } : {}),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(tools.length ? { tools: tools.map(tool => ({ name: tool.function.name, description: tool.function.description, input_schema: tool.function.parameters })) } : {}),
  }
}

export class DeepSeekAccountProvider implements LLMProvider {
  readonly name = 'deepseek-account'
  constructor(private readonly auth: DeepSeekAccountAuth, private readonly request: typeof fetch = fetch) {}
  listModels(): string[] { return ['deepseek-v4-flash', 'deepseek-v4-pro'] }
  async listModelInfos() { return this.listModels().map(id => ({ id, vision: false, contextWindow: 1_000_000, supportedEndpoints: ['/v1/messages'], reasoningEfforts: ['low', 'high', 'max'] })) }
  async chat(messages: ChatMessage[], tools: ToolDefinition[], options: LLMProviderOptions): Promise<LLMResponse> {
    const endpoint = `${DEEPSEEK_INFERENCE}/v1/messages`
    const grant = this.auth.resolve(endpoint)
    const signal = AbortSignal.any([grant.signal, ...(options.signal ? [options.signal] : []), AbortSignal.timeout(300_000)])
    signal.throwIfAborted()
    return measureProviderAttempt(() => this.send(endpoint, grant, signal, messages, tools, options), signal)
  }

  private async send(endpoint: string, grant: { token: string }, signal: AbortSignal, messages: ChatMessage[], tools: ToolDefinition[], options: LLMProviderOptions): Promise<LLMResponse> {
    const response = await this.request(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', 'accept': 'text/event-stream', 'anthropic-version': '2023-06-01', 'x-dsh-auth-token': grant.token },
      redirect: 'error', body: JSON.stringify(deepseekAccountRequest(messages, tools, options)), signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 401) { try { this.auth.reject(grant.token) } catch { /* Rejected token remains blocked in memory if removal fails. */ } }
      // Do not surface arbitrary server text, which may contain secrets.
      throw new ProviderHttpError(response.status, 'DeepSeek Account request rejected', response.status === 401 ? 'ACCOUNT_TOKEN_INVALID' : undefined, { provider: this.name })
    }
    observeResponseMode('stream')
    return readMessagesStream(response, options.model, signal, this.name)
  }
}
