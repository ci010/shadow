/** Only these fixed messages may cross the display boundary for QQ failures. */
export const qqDeliveryMessages = {
  expired: 'The QQ reply window expired. Ask the sender to send another message.',
  invalid_source: 'The original QQ message is unavailable for replies.',
  quota: 'The reply limit for this QQ message was reached.',
  duplicate: 'QQ rejected a duplicate reply.',
  rate: 'QQ rate-limited this reply.',
  permission: 'QQ denied delivery. Check whether this chat allows proactive messages from the bot.',
  attachment: 'QQ attachment preparation failed. This and subsequent attachments were not sent.',
  unknown: 'QQ delivery could not be confirmed. Check QQ before retrying.',
} as const

export function isQQDeliveryKind(value: unknown): value is keyof typeof qqDeliveryMessages {
  return typeof value === 'string' && Object.hasOwn(qqDeliveryMessages, value)
}

/** Display-only output, including host delivery receipts. Never a provider message. */
export interface CommandReceipt {
  id: string
  command: string
  output: string
  timestamp: string
  failed: boolean
}

export function isCommandReceipt(value: unknown): value is CommandReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string' && record.id.length > 0
    && typeof record.command === 'string' && (record.command.trimStart().startsWith('/')
      || record.command === 'QQ' && record.failed === true && isQQDeliveryKind(record.output))
    && typeof record.output === 'string'
    && typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp))
    && typeof record.failed === 'boolean'
}
