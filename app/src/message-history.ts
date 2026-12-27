import { i18n, t } from './i18n.ts'
import type { SessionMessageSource } from './message-author.ts'
import type { ToolActivityMessage } from './tool-activity.ts'

export interface HistoryMessage extends ToolActivityMessage {
  role: string
  content: string
  timestamp?: string
  event?: string
  isSystemEvent?: boolean
  isSummary?: boolean
  sessionSource?: SessionMessageSource
  senderName?: string
}

export interface MessageHistoryMarker {
  index: number
  preview: string
  timestamp?: string
  kind: 'user' | 'assistant'
  label: string
  source: string
}

export function isUserMessage(message: HistoryMessage): boolean {
  return message.role === 'user' && !message.isSystemEvent && !message.isSummary && !message.event && !message.sessionSource
}

export function resendableUserMessage<T extends HistoryMessage>(messages: readonly T[]): T | undefined {
  const last = messages.findLast(message => message.role !== 'command')
  return last && isUserMessage(last) ? last : undefined
}

// Share Intl setup across virtual row mounts. Renew on a clock tick so a
// change of system time zone doesn't leave long-lived panes in the old zone.
function footerFormats(locale: string, tick: number) {
  return {
    locale, tick,
    title: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'long' }),
    date: new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }),
    time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    relative: new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }),
    numeric: new Intl.RelativeTimeFormat(locale, { numeric: 'always' }),
  }
}
let footer: ReturnType<typeof footerFormats> | undefined

export function messageTime(timestamp?: string, locale: string = i18n.global.locale.value, now = new Date()): { dateTime?: string; label: string; title: string } {
  const date = typeof timestamp === 'string' && timestamp ? new Date(timestamp) : undefined
  if (!date || !Number.isFinite(date.getTime())) return { label: t('Time unavailable'), title: t('No timestamp was recorded for this message.') }
  const tick = Math.floor(now.getTime() / 15_000)
  if (footer?.locale !== locale || footer.tick !== tick) footer = footerFormats(locale, tick)
  // Compare calendar dates, not elapsed 24-hour periods (midnight and DST matter).
  const calendarDay = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate())
  const days = (calendarDay(now) - calendarDay(date)) / 86_400_000
  const day = days >= 0 && days < 4
    ? (days < 2 ? footer.relative : footer.numeric).format(-days, 'day')
    : footer.date.format(date)
  return { dateTime: date.toISOString(), label: `${day} ${footer.time.format(date)}`, title: footer.title.format(date) }
}

export function messageHistoryMarkers(messages: readonly HistoryMessage[]): MessageHistoryMarker[] {
  const markers: MessageHistoryMarker[] = []
  messages.forEach((message, index) => {
    if (message.commandReceipt || message.isError) return
    if (isUserMessage(message)) {
      markers.push({
        index, kind: 'user', source: message.senderName || t('User'), label: t('User message'),
        preview: message.content.replace(/\s+/g, ' ').trim() || t('Attachment'), timestamp: message.timestamp,
      })
    } else if (message.role === 'assistant' && !message.event && !message.isSystemEvent && !message.isSummary && !message.sessionSource) {
      const preview = message.content.replace(/\s+/g, ' ').trim()
      if (preview) markers.push({
        index, kind: 'assistant', source: t('Assistant'), label: t('Assistant message'), preview, timestamp: message.timestamp,
      })
    }
  })
  return markers
}

export function formatMessageTime(timestamp?: string, now = new Date(), locale: string = i18n.global.locale.value): string {
  if (typeof timestamp !== 'string' || !timestamp) return t('Time unavailable')
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return t('Time unavailable')
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  const day = date.toDateString() === now.toDateString() ? t('Today')
    : date.toDateString() === yesterday.toDateString() ? t('Yesterday')
    : new Intl.DateTimeFormat(locale, {
      month: 'short', day: 'numeric',
      ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
    }).format(date)
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
  return `${day}, ${time}`
}
