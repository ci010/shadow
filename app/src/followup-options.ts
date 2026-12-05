export interface FollowUpOptionMessage {
  role: string
  event?: string
  isError?: boolean
  isSummary?: boolean
  sessionSource?: unknown
  options?: readonly string[]
  attachmentBody?: { options?: readonly string[] }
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
 * follow-up option buttons. Only the latest message in the conversation,
 * when idle and without a pending ask, exposes active options.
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
  if (index !== messages.length - 1) return undefined
  return followUpOptions(messages[index])
}
