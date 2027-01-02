import type { ChatMessage } from '../providers/provider.ts'

/**
 * Remove incomplete tool-use / orphaned tool-result pairs.
 *
 * Keeps only assistant messages whose every tool_call has a matching
 * tool result, and tool messages whose tool_call_id was declared by
 * an assistant message.
 */
export function sanitizeToolPairs(messages: ChatMessage[]): ChatMessage[] {
  const declaredIds = new Set<string>()
  const resultIds = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.tool_calls) {
      for (const tc of msg.tool_calls) declaredIds.add(tc.id)
    } else if (msg.role === 'tool' && msg.tool_call_id) {
      resultIds.add(msg.tool_call_id)
    }
  }

  let incomplete = 0, orphaned = 0
  const filtered = messages.filter(msg => {
    if (msg.role === 'assistant' && msg.tool_calls?.some(call => !resultIds.has(call.id))) {
      incomplete++
      return false
    }
    if (msg.role === 'tool' && msg.tool_call_id && !declaredIds.has(msg.tool_call_id)) {
      orphaned++
      return false
    }
    return true
  })
  if (incomplete && resultIds.size) {
    // A partial parallel batch can already have results. The first pass knew
    // about its declaration, but that declaration is no longer in the view.
    declaredIds.clear()
    for (const msg of filtered) {
      if (msg.role === 'assistant' && msg.tool_calls) for (const call of msg.tool_calls) declaredIds.add(call.id)
    }
    let kept = 0
    for (const msg of filtered) {
      if (msg.role === 'tool' && msg.tool_call_id && !declaredIds.has(msg.tool_call_id)) orphaned++
      else filtered[kept++] = msg
    }
    filtered.length = kept
  }
  if (incomplete || orphaned) console.warn(`[session] Filtered tool pairs: incomplete_batches=${incomplete} orphaned_results=${orphaned}`)
  return filtered
}

/**
 * Truncate a message array to `maxMessages`, then sanitize to avoid
 * broken tool-use / tool-result pairs at the truncation boundary.
 */
export function truncatePreservingToolPairs(
  messages: ChatMessage[],
  maxMessages: number,
): ChatMessage[] {
  if (messages.length <= maxMessages) return messages
  return sanitizeToolPairs(messages.slice(-maxMessages))
}
