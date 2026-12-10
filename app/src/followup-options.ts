export const FOLLOW_UP_OPTION_MIME = 'application/x-shadow-followup-option'

export function startFollowUpOptionDrag(
  data: Pick<DataTransfer, 'setData' | 'effectAllowed'> | null,
  option: string,
): boolean {
  if (!data || !option) return false
  data.setData(FOLLOW_UP_OPTION_MIME, option)
  data.setData('text/plain', option)
  data.effectAllowed = 'copy'
  return true
}

export function hasFollowUpOptionDrag(data: Pick<DataTransfer, 'types'> | null): boolean {
  return !!data && Array.from(data.types).includes(FOLLOW_UP_OPTION_MIME)
}

export function readFollowUpOptionDrag(data: Pick<DataTransfer, 'types' | 'getData'> | null): string | undefined {
  if (!data || !hasFollowUpOptionDrag(data)) return undefined
  const text = data.getData(FOLLOW_UP_OPTION_MIME) || data.getData('text/plain')
  return text || undefined
}

export function insertFollowUpOptionText(
  current: string,
  option: string,
): { text: string; caret: number } {
  if (!current) return { text: option, caret: option.length }
  const separator = /\s$/.test(current) ? '' : '\n'
  const text = `${current}${separator}${option}`
  return { text, caret: text.length }
}

export interface FollowUpOptionMessage {
  role: string
  event?: string
  isSystemEvent?: boolean
  isError?: boolean
  isSummary?: boolean
  sessionSource?: unknown
  options?: readonly string[]
  attachmentBody?: { options?: readonly string[] }
}

function isUserReply(msg: FollowUpOptionMessage | undefined): boolean {
  return !!msg && msg.role === 'user' && !msg.isSystemEvent && !msg.isSummary && !msg.event && !msg.sessionSource
}

/**
 * Return parsed follow-up options on an assistant message regardless of whether
 * they are currently interactive, so options remain visible after follow-up turns.
 */
export function followUpOptions(msg: FollowUpOptionMessage | undefined): readonly string[] | undefined {
  if (!msg || msg.role !== 'assistant' || msg.event || msg.isError || msg.isSummary || msg.sessionSource) return undefined
  const options = msg.options ?? msg.attachmentBody?.options
  return options?.length ? options : undefined
}

/**
 * Determine whether the assistant message at `index` should show interactive
 * follow-up option buttons. Options stay interactive until a subsequent real
 * user reply appears, while still respecting busy, ask, history, and execution states.
 */
export function activeFollowUpOptions(
  messages: readonly FollowUpOptionMessage[],
  index: number,
  state: {
    streaming: boolean
    requestBusy: boolean
    hasActiveAsk: boolean
    viewingHistory: boolean
    isExecution: boolean
  },
): readonly string[] | undefined {
  if (state.streaming || state.requestBusy || state.hasActiveAsk || state.viewingHistory || state.isExecution) return undefined
  for (let i = index + 1; i < messages.length; i++) {
    if (isUserReply(messages[i])) return undefined
  }
  return followUpOptions(messages[index])
}
