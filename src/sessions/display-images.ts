import { createHash } from 'node:crypto'
import type { ChatMessage, ImageContentPart } from '../providers/provider.ts'
import { projectHistoryMessages, recentHistoryWindow, parseHistoryOffset } from '../shared/history-wire.ts'

// Bound the default window after projecting pictures, not the model input. Deliberate
// HTTP prepends pin their offset; never silently discard rows a reader already has.
export const INITIAL_DISPLAY_BYTES = 2 * 1024 * 1024
const hashes = new WeakMap<ImageContentPart, { url: string; original?: string; id: string }>()

export function displayImageId(part: ImageContentPart): string | undefined {
  const url = part.image_url?.url
  if (typeof url !== 'string' || !/^data:image\/(?:jpeg|png|gif|webp);base64,/i.test(url)) return
  const original = part.originalUpload?.sha256
  const known = hashes.get(part)
  if (known && known.url === url && known.original === original) return known.id
  const id = createHash('sha256').update(url).update('\0').update(original ?? '').digest('hex')
  hashes.set(part, { url, original, id })
  return id
}

/** Keep provider/history bytes immutable. Never traverse tool arguments or replace
 * lookalike strings in text. Even full legacy reads must not leak upload metadata. */
export function displayMessage<T extends Partial<ChatMessage>>(message: T, segment?: number): T {
  if (!Array.isArray(message.content)) return message
  let changed = false
  const content = message.content.map(part => {
    if (part?.type !== 'image_url') return part
    const id = segment === undefined ? undefined : displayImageId(part)
    if (!part.originalUpload && !id) return part
    changed = true
    const { originalUpload: _private, ...publicPart } = part
    return id ? { ...publicPart, image_url: { ...part.image_url, url: `shadow-image:${id}:${segment}` } } : publicPart
  })
  return changed ? { ...message, content } : message
}

export function displayHistory(history: ChatMessage[], segment?: number) {
  return projectHistoryMessages(history, segment !== undefined).map(message => displayMessage(message, segment))
}

export function displayWindow(history: ChatMessage[], query: URLSearchParams, physicalId: string, segment: number, skipped = 0) {
  const window = recentHistoryWindow(history, query, physicalId, skipped)
  const messages = window.messages.map(message => displayMessage(message, segment))
  const offset = parseHistoryOffset(query.get('historyFrom'))
  if (query.get('historyPhysicalId') === physicalId && offset !== undefined && offset <= messages.length + window.start) {
    return { messages, start: window.start }
  }
  // Preserve tool pairs as indivisible groups. A giant newest group is allowed
  // through to the hub's per-chat HTTP fallback rather than returning no rows.
  let start = messages.length, remaining = INITIAL_DISPLAY_BYTES
  while (start > 0) {
    let i = start
    do {
      remaining -= Buffer.byteLength(JSON.stringify(messages[--i])) + 1
    } while (i > 0 && messages[i]?.role === 'tool')
    if (remaining < 0 && start < messages.length) break
    start = i
  }
  return { messages: messages.slice(start), start: window.start + start }
}
