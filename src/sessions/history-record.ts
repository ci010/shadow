import type { ChatMessage } from '../providers/provider.ts'
import { parseResponseContext } from './response-context-contract.ts'

/** These records never advance a model-history fork offset. */
export function isHistoryControl(parsed: Record<string, unknown>): boolean {
  return parsed.event === 'command_result' || Object.hasOwn(parsed, 'input_request') || Object.hasOwn(parsed, 'yield_decision') || Object.hasOwn(parsed, 'yield_review')
    || Object.hasOwn(parsed, 'yield_invalidation') || Object.hasOwn(parsed, 'decision_input')
}

/** Decode only fields visible through history. Admission and display filtering
 * are distinct and must be applied by the caller before projecting a record. */
export function historyMessage(parsed: Record<string, unknown>): ChatMessage | undefined {
  const isMessage = typeof parsed.role === 'string'
  // Detect init context: summary_context on a start event (compacted session)
  const isSessionInit = typeof parsed.summary_context === 'string' &&
    typeof parsed.next_session_id !== 'string'

  if (isSessionInit) {
    return {
      role: 'user',
      content: String(parsed.summary_context ?? ''),
      name: '__compaction_summary__',
    }
  }

  if (isMessage) {
    const event = parsed as unknown as ChatMessage
    const msg: ChatMessage = {
      role: event.role,
      content: event.content,
      ...(event.realtime === true && (event.role === 'user' || event.role === 'assistant' || event.role === 'tool')
        ? { realtime: true, ...(event.realtimeDesktop === true ? { realtimeDesktop: true } : {}) } : {}),
      reasoning_content: event.reasoning_content,
      reasoning_text: event.reasoning_text,
      provider_state: event.role === 'assistant'
        ? event.provider_state
        : undefined,
      ...(event.role === 'assistant' && event.name === 'native-video' && event.video_round ? { video_round: event.video_round } : {}),
      ...((event.role === 'user' || event.role === 'tool' && event.name === 'read') && Array.isArray(event.video_sources)
        ? { video_sources: event.video_sources } : {}),
      responseContext: event.role === 'assistant' ? parseResponseContext(parsed.responseContext) : undefined,
      tool_calls: event.tool_calls as ChatMessage['tool_calls'],
      tool_call_id: event.tool_call_id,
      name: event.name,
    }
    if (event.role === 'assistant' && event.usage) msg.usage = event.usage
    if (event.timestamp) msg.timestamp = event.timestamp
    return msg
  }
}
