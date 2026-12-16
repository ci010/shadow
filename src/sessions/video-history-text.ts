import type { ChatMessage } from '../providers/provider.ts'
import { withoutVideoState } from '../shared/history-wire.ts'

/** Native results store display media inside JSON text. Remove just the
 * observation payload before text truncation, capture or serialization. */
export function videoHistoryText(message: ChatMessage): ChatMessage['content'] {
  const { role, name, content } = message
  if (role !== 'tool' || (name !== 'video.view' && name !== 'video.metadata') ||
      typeof content !== 'string' || !/^\s*\{/.test(content)) return content
  try {
    const result = JSON.parse(content)
    if (!Object.hasOwn(result, 'output')) return content
    delete result.output
    return JSON.stringify(result)
  } catch {
    // A truncated observation must not fall back to a prefix of a data URL.
    return /data:(image|audio)\//i.test(content) ? '[invalid video result; media omitted]' : content
  }
}

/** Scoped VFS and learning retain structured history, not just rendered lines. */
export function textHistoryMessage(message: ChatMessage): ChatMessage {
  const safe = withoutVideoState(message)
  const content = videoHistoryText(safe)
  return content === safe.content ? safe : { ...safe, content }
}
