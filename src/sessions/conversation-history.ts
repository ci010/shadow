import { displayHistory, displayWindow } from './display-images.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionManager } from './session-manager.ts'
import { ConversationLogRead } from './conversation-log.ts'
import { parseHistoryOffset } from '../shared/history-wire.ts'

function requestWindow(log: ConversationLogRead, query: URLSearchParams) {
  const from = query.get('historyPhysicalId') === log.physicalId ? parseHistoryOffset(query.get('historyFrom')) : undefined
  log.window = { from, skipped: 0, totalBefore: 0 }
}

/** Shared conversation display read model; the caller owns transport authorization. */
export async function readConversationHistory(
  sessions: SessionManager, channel: string, chatId: string, query: URLSearchParams, log?: ConversationLogRead,
) {
  const sessionId = `${channel}:${chatId}`
  // A draft has no session until prepare/send. Never preview a missing,
  // deleted or other-Project ID as though it were a real conversation.
  const initialState = sessions.getSessionState(sessionId)
  if (!initialState) {
    return { error: 'session_not_found', status: 404 } as const
  }
  const initialPhysicalId = physicalSessionId(initialState)
  log ??= new ConversationLogRead(initialPhysicalId)
  const recent = query.get('historyWindow') === 'recent'
  if (recent) requestWindow(log, query)
  // Legacy readers retain the full context contract; the conversation tab
  // requests context separately only when opening Diagnosis.
  const { systemPrompt, tools } = recent ? { systemPrompt: '', tools: [] }
    : await sessions.getContext({ sessionId, channel })
  // Keep offsets stable within a physical segment even when its logical
  // history grows beyond the legacy endpoint's rolling message cap.
  const { messages: history } = await sessions.getHistory(
    sessionId, recent ? { maxMessages: Number.MAX_SAFE_INTEGER } : undefined, log,
  )
  const commandResults = await sessions.getCommandResults(sessionId, undefined, log)
  const decisionRecords: unknown[] = []
  const state = sessions.getSessionState(sessionId)
  if (!state) return { error: 'session_not_found', status: 404 } as const
  const { segmentIndex } = state
  // Do not label context read before an awaited rollover with the new segment.
  if (physicalSessionId(state) !== initialPhysicalId) return { error: 'session_segment_changed', status: 409 } as const
  const window = recent ? displayWindow(history || [], query, initialPhysicalId, segmentIndex, log.window?.skipped) : undefined
  const data = { chatId, systemPrompt, history: window?.messages ?? displayHistory(history || []), commandResults, decisionRecords, tools,
    ...(window ? { historyStart: window.start } : {}),
    segmentIndex, currentPhysicalId: physicalSessionId(state),
    previousPhysicalId: segmentIndex > 0 ? physicalSessionId(state, segmentIndex - 1) : null,
  }
  return { data, historyStart: window?.start }
}

/** Shared logical history projection; physical IDs stay on the cold HTTP route. */
export async function readLogicalConversationHistory(sessions: SessionManager, key: string, query: URLSearchParams,
  { offset, pageSize, shallow }: { offset?: number; pageSize?: number; shallow: boolean }, log?: ConversationLogRead,
) {
  const beforeState = await sessions.readSessionState(key)
  // Compaction advances the live state object in place while a paged read awaits.
  const beforePhysicalId = beforeState && physicalSessionId(beforeState)
  if (beforePhysicalId) log ??= new ConversationLogRead(beforePhysicalId)
  const recent = shallow && pageSize === undefined && query.get('historyWindow') === 'recent'
  if (recent && log) requestWindow(log, query)
  const { messages, total } = await sessions.getHistory(
    key,
    { offset, pageSize, shallow }, log,
  )
  // Include segment info so the UI can navigate to previous segments
  const state = await sessions.readSessionState(key)
  const segmentIndex = state?.segmentIndex ?? 0
  const currentPhysicalId = physicalSessionId(state ?? { sessionId: key, segmentIndex })
  let previousPhysicalId: string | null = null
  if (segmentIndex > 0) {
    previousPhysicalId = physicalSessionId(state ?? { sessionId: key, segmentIndex }, segmentIndex - 1)
  }
  const window = recent ? displayWindow(messages, query, currentPhysicalId, segmentIndex, log?.window?.skipped) : undefined
  const data = {
    key,
    total,
    offset,
    pageSize,
    ...(window ? { historyStart: window.start } : {}),
    messages: window?.messages ?? displayHistory(messages, query.get('display') === 'true' ? segmentIndex : undefined),
    commandResults: await sessions.getCommandResults(key, undefined, log),
    decisionRecords: [],
    segmentIndex,
    currentPhysicalId,
    previousPhysicalId,
  }
  if (shallow && pageSize === undefined && (window || query.has('snapshot'))) {
    const afterState = await sessions.readSessionState(key)
    if (!afterState || beforePhysicalId !== currentPhysicalId || physicalSessionId(afterState) !== currentPhysicalId) {
      return { error: 'history_conflict' } as const
    }
  }
  return { data }
}
