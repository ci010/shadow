import type { ChatMessage } from '../providers/provider.ts'
import { formatSessionMessage } from '../sessions/history-view.ts'

export const unknownCoordinate = 'Unknown tool call coordinate in physical session.'

/** Same textual view for VFS reads and host-side page verification. */
export function sessionCallView(messages: ChatMessage[], physical: string, callId: string): string {
  return renderCall(messages.entries(), physical, callId)
}

function renderCall(entries: Iterable<[number, ChatMessage]>, physical: string, callId: string): string {
  const selected: string[] = []
  let found = false
  for (const [index, message] of entries) {
    const call = message.role === 'assistant' ? message.tool_calls?.find(call => call.id === callId) : undefined
    if (call) {
      found = true
      selected.push(formatSessionMessage({ ...message, tool_calls: [call] }, index + 1).join('\n'))
    }
    if (message.role === 'tool' && message.tool_call_id === callId) selected.push(formatSessionMessage(message, index + 1).join('\n'))
  }
  if (!found) throw new Error(`Unknown tool call ${JSON.stringify(callId)} in physical session ${physical}.`)
  return `Physical Session ID: ${physical}; tool call: ${callId}\n\n${selected.join('\n\n')}`
}

/** A result number is NOT a call number. Only suggest an exact, unique,
 * preceding request with a single result in this same physical segment.
 * Validate all requested pairs together, without indexing unrelated calls. */
export function resultCalls(messages: ChatMessage[], numbers: Iterable<number>) {
  const candidates = new Map<string, { result: number; request?: number; slot?: number }>()
  for (const number of numbers) {
    const result = messages[number - 1]
    if (result?.role === 'tool' && result.tool_call_id) candidates.set(result.tool_call_id, { result: number })
  }
  for (const [index, message] of messages.entries()) {
    if (!candidates.size) break
    if (message.role === 'tool' && message.tool_call_id && candidates.get(message.tool_call_id)?.result !== index + 1) {
      candidates.delete(message.tool_call_id)
    }
    if (message.role !== 'assistant') continue
    for (const [slot, call] of (message.tool_calls ?? []).entries()) {
      const pair = candidates.get(call.id)
      if (!pair) continue
      if (pair.request || index + 1 >= pair.result) candidates.delete(call.id)
      else { pair.request = index + 1; pair.slot = slot + 1 }
    }
  }
  const pairs = new Map<number, { number: number; coordinate: string; hint: string; view(physical: string): string }>()
  for (const [id, { request, slot, result }] of candidates) {
    if (!request || !slot) continue
    const coordinate = `${request}.${slot}`
    pairs.set(result, { number: request, coordinate,
      hint: ` #${result} is a tool result. Use /c/${coordinate} on this physical session (assistant message.call), not the result number.`,
      view: physical => renderCall([[request - 1, messages[request - 1]], [result - 1, messages[result - 1]]], physical, id) })
  }
  return pairs
}

export function resultCall(messages: ChatMessage[], number: number) {
  return resultCalls(messages, [number]).get(number)
}
