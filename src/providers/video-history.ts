import type { ChatMessage } from './provider.ts'
import { mediaLimits, nativeMediaRoute } from './native-media.ts'

export type Item = Record<string, unknown>
export const isItem = (item: unknown): item is Item => !!item && typeof item === 'object' && !Array.isArray(item)
export const videoCall = (item: unknown) => isItem(item) &&
  (item.type === 'video_metadata_call' || item.type === 'video_read_call')
export const callId = (id: unknown): id is string => typeof id === 'string' && /^[\w.-]{1,256}$/.test(id)
export const deferred = (call_id: unknown) => ({ type: 'function_call_output', call_id,
  output: 'Not executed: finish video inspection first, then reissue this function call if still needed.' })

/** Validate whole rounds before rendering input. References are positions, not reader capabilities. */
export function videoHistory(messages: ChatMessage[], validate: (item: unknown) => unknown,
  outputs: (batch: { call: Item, value?: unknown }[]) => unknown[]) {
  const positions = new Map<string, number>()
  const calls = new Set<string>()
  const groups = new Map<number, { items: unknown[], count: number }>()
  for (const [index, message] of messages.entries()) {
    const refs = message.video_refs
    if ((message.role === 'user' || message.role === 'tool') && Array.isArray(refs) && refs.length <= mediaLimits.attachments) {
      for (const id of refs) {
        if (typeof id === 'string' && /^video_[1-9]\d{0,7}$/.test(id)) {
          positions.set(id, positions.has(id) ? -1 : index)
        }
      }
    }
    if (message.tool_call_id) calls.add(message.tool_call_id)
    for (const call of message.tool_calls ?? []) calls.add(call.id)
    const state = message.provider_state
    if (state && nativeMediaRoute(state.provider, state.model) && Array.isArray(state.outputItems)) {
      for (const item of state.outputItems) if (item?.type === 'function_call') calls.add(item.call_id)
    }
  }
  // Prefer recent rounds when the replay budget is exceeded; never split a batch.
  for (let start = messages.length - 1; start >= 0; start--) {
    const round = messages[start].video_round
    if (round?.index !== 0 || !Array.isArray(round.items)) continue
    try {
      const batch: { call: Item, value?: unknown }[] = []
      const ids = new Set<string>()
      let count = 0
      for (const item of round.items) {
        if (!isItem(item)) throw new Error()
        if (!videoCall(item)) validate(item)
        if (!videoCall(item) && item.type !== 'function_call') continue
        const id = item.call_id
        if (!callId(id) || calls.has(id) || ids.has(id) || ids.size >= 16) throw new Error()
        ids.add(id)
        if (item.type === 'function_call') {
          batch.push({ call: item })
          continue
        }
        const position = typeof item.video_id === 'string' ? positions.get(item.video_id) : undefined
        if ((item.id !== undefined && (typeof item.id !== 'string' || !item.id)) ||
          position == null || position < 0 || position >= start || item.execution !== 'client' ||
          (item.status !== undefined && item.status !== 'completed')) throw new Error()
        const message = messages[start + count]
        const part = message?.video_round
        if (message?.role !== 'assistant' || message.tool_calls?.length || part?.callId !== id || part.index !== count ||
          !Array.isArray(part.items) || (count && part.items.length)) throw new Error()
        batch.push({ call: item, value: message.video_output })
        count++
      }
      if (!count) continue
      const items = [...round.items, ...outputs(batch)]
      groups.set(start, { items, count })
      for (const id of ids) calls.add(id)
    } catch {
      // Unknown, truncated or invalid historical items leave all summaries in place.
    }
  }
  return {
    groups, positions, calls,
    references: (index: number) => {
      const refs = messages[index].video_refs
      return Array.isArray(refs) ? refs.filter(id => positions.get(id) === index) : []
    },
  }
}
