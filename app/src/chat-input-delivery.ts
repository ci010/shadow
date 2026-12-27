import type { ChatInputDelivery } from '../../src/shared/chat-input-delivery.ts'
import { t } from './i18n.ts'

export function imageFailureLabel({ index, reason }: NonNullable<ChatInputDelivery['imageFailure']>): string {
  switch (reason) {
    case 'convert': return t('Chat image #{index}: conversion failed. Retry or send a PNG or JPEG.', { index })
    case 'invalid': return t('Chat image #{index}: could not read the image. Check the file or send another image.', { index })
  }
}

interface DeliveryTimelineMessage {
  requestId?: string
  delivery?: string
}

/** A scheduling snapshot can overlap saved history before provider dispatch.
 * Prefer the scheduling entry until Main dispatches the input and drops it.
 * Local submissions without a receipt have no authoritative ID to reconcile.
 */
export function mergeInputDelivery<T extends DeliveryTimelineMessage>(
  history: T[], snapshot: T[] | undefined, previous: T[],
): T[] {
  const local = previous.filter(message => message.delivery && !message.requestId)
  const pending = snapshot ?? previous.filter(message => message.delivery && message.requestId)
  const pendingIds = new Set(pending.flatMap(message => message.requestId ? [message.requestId] : []))
  return [...history.filter(message => !message.requestId || !pendingIds.has(message.requestId)), ...pending, ...local]
}
