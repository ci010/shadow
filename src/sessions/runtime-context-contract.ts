import type { ChatMessage } from '../providers/message-contract.ts'

/** Recognize only a host event envelope, never event-looking text in a user's payload. */
export function isRuntimeContextEvent(message: ChatMessage): boolean {
  if (message.role !== 'user' || message.name !== 'runtime-context' || !Array.isArray(message.content)) return false
  const metadata = message.content[0]
  return metadata?.type === 'text' && /^<event type="runtime-context-(work|team|audience|working-context|session-notes|model-capabilities|provider-failure|qq-delivery|native-video)" source="runtime-context" event-id="[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}" \/>$/.test(metadata.text)
}

/** Internal reminders are part of model history, not messages from the user. */
export function isSessionLocalSnapshot(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const message = value as ChatMessage
  if (!isRuntimeContextEvent(message) || !Array.isArray(message.content)) return false
  const metadata = message.content[0]
  return metadata?.type === 'text' && /^<event type="runtime-context-(session-notes|team)" /.test(metadata.text)
}

/** Model diagnostics are separate from display-only QQ command receipts. */
export function isQQDeliveryEvent(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const message = value as ChatMessage
  if (!isRuntimeContextEvent(message) || !Array.isArray(message.content)) return false
  const metadata = message.content[0]
  return metadata?.type === 'text' && metadata.text.startsWith('<event type="runtime-context-qq-delivery" ')
}

/** Read compatibility only. New video operations persist normal tool pairs. */
export function isLegacyVideoEvent(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const message = value as ChatMessage
  if (!isRuntimeContextEvent(message) || !Array.isArray(message.content)) return false
  const metadata = message.content[0]
  return metadata?.type === 'text' && typeof metadata.text === 'string' && metadata.text.startsWith('<event type="runtime-context-native-video" ')
}
