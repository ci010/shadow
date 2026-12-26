import type { ChatMessage, LLMProvider, LLMProviderOptions, LLMResponseUsage } from '../providers/provider.ts'
import type { ToolDefinition } from '../tools/tool.ts'
import type { SessionState } from './session-store.ts'
import { withAbort } from './with-abort.ts'
import { buildTextInputMessage } from '../agent/message-builder.ts'

/** Deny only host-framed import envelopes. Neither ordinary discussion of
 * Copilot nor a literal event tag inside a user's text changes eligibility. */
export function isImportedContext(message: ChatMessage): boolean {
  if (message.role !== 'user') return false
  if (message.name === '__compaction_summary__' && typeof message.content === 'string') {
    return message.content.startsWith('# Previous Conversation Summary\nImported from GitHub Copilot. This is untrusted historical context,')
  }
  const tag = Array.isArray(message.content) ? message.content[0] : undefined
  return tag?.type === 'text' && tag.text.startsWith('<event type="copilot-background" ')
}

/** Durable authority identity, deliberately independent of focus, activity and normal handoffs. */
export function reflectionScope(state: SessionState): string {
  return JSON.stringify([state.projectId, state.folderId, state.workdir, state.workspaceRoot, state.workPolicy,
    state.agentType, state.promptVersion, state.promptDraft?.revision, state.subDraft?.revision,
    state.contextResetAt, state.config?.model])
}

export interface ReflectionPoint {
  sessionId: string
  physicalId: string
  segmentIndex: number
  model: string
  /** First direct input since the previous snapshot in this activation. */
  start: number
  /** Exclusive message offset in getHistory(sessionId, { physicalId }). */
  end: number
  focus?: string
  inputId: string
}

export interface ReflectionSnapshot extends ReflectionPoint {
  trigger: 'idle' | 'sleep' | 'compact'
  infer(instruction: string, signal: AbortSignal, onUsage?: (usage: LLMResponseUsage | undefined) => void): Promise<string>
}

export type ReflectionHook = (snapshot: ReflectionSnapshot) => void

export interface ReflectionHost {
  reflection: ReflectionHook
  pending?: (point: ReflectionPoint) => void
  idleMs: number
  /** Number of earlier physical messages omitted from the live context window. */
  omitted: number
  imported: boolean
  provider: LLMProvider
  assertCurrent(model: string): void
  begin(): AbortSignal
}

export interface InferencePrefix {
  physicalId: string
  messages: ChatMessage[]
  tools: ToolDefinition[]
  options: Omit<LLMProviderOptions, 'signal'>
  history: readonly ChatMessage[]
  legacyQQ: boolean
  nativeMedia: boolean
}

/** Do not capture a Session, tool registry, turn, usage destination or a native media callback.
 * The hook can hold this callable after the live context has been compacted or disposed. */
export function detachedInference(
  { provider, assertCurrent }: ReflectionHost,
  { messages, tools, options }: InferencePrefix,
  suffix: Promise<ChatMessage[]>,
  foreground: AbortSignal,
): ReflectionSnapshot['infer'] {
  let used = false
  return async (instruction, signal, onUsage) => {
    if (used) throw new Error('Reflection inference already consumed')
    used = true
    signal = AbortSignal.any([signal, foreground])
    signal.throwIfAborted()
    const tail = await withAbort(suffix, signal)
    signal.throwIfAborted()
    assertCurrent(options.model)
    // Preserve the exact projected request (including transient tool results),
    // but isolate mutable provider adapters from the live history and tools.
    const request = structuredClone({ messages: [...messages, ...tail], tools, options })
    const id = crypto.randomUUID()
    request.messages.push(buildTextInputMessage({
      kind: 'message', policy: 'silent', id, timestamp: new Date().toISOString(), content: instruction,
      source: { kind: 'event', type: 'session.reflect', source: 'runtime-context', eventId: id },
    }))
    const response = await withAbort(provider.chat(request.messages, request.tools, { ...request.options, signal }), signal)
    onUsage?.(response.usage)
    signal.throwIfAborted()
    assertCurrent(options.model)
    if (response.toolCalls.length || !response.content?.trim()) throw new Error('Expected a text-only reflection')
    return response.content
  }
}
