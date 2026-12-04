export interface FollowUpOptionMessage {
  role: string
  event?: string
  isError?: boolean
  isSummary?: boolean
  sessionSource?: unknown
  attachmentBody?: { options?: readonly string[] }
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
  const msg = messages[index]
  if (!msg || msg.role !== 'assistant' || msg.event || msg.isError || msg.isSummary || msg.sessionSource) return undefined
  const options = msg.attachmentBody?.options
  return options?.length ? options : undefined
}
