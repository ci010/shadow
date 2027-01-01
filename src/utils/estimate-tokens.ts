import type { ChatMessage } from '../providers/provider.ts'

export function estimateTokens(messages: ChatMessage[]): number {
  // Simple heuristic: 1 token per 4 characters, plus 10 tokens per message for metadata
  return Math.ceil(messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0))
}

/** Keep fractional costs until the final sum, including when removing a prefix. */
export function estimateMessageTokens(msg: ChatMessage): number {
  const contentLength = typeof msg.content === 'string'
    ? msg.content.length
    : Array.isArray(msg.content)
      ? msg.content.reduce(
        (len, part) => len +
          // Image cost is provider-specific; never count base64 as text tokens.
          (part.type === 'text' ? part.text.length : 4096 * 4),
        0,
      )
      : 0
  return contentLength / 4 + 10
}