import { physicalSessionId } from '../session-identity.ts'
import type { SessionStartEvent, SessionState, SessionStore } from '../session-store.ts'

export interface HistoryText {
  role: 'user' | 'assistant'
  content: string
  timestamp?: string
}

/** Host-only construction of an already handed-off chat. No input admission,
 * provider state, native tools, pending turn, or synthetic unread replies. */
export interface InitialHandoff {
  history: AsyncIterable<HistoryText[]>
  summary: (previousPhysicalId: string) => string
  assertCurrent: () => Promise<void>
}

export async function saveInitialHandoff(store: SessionStore, state: SessionState, start: SessionStartEvent, seed: InitialHandoff) {
  const { sessionId } = state
  const previous = physicalSessionId(state, 0), current = physicalSessionId(state, 1)
  // A deleted conversation may have left logs for a fork. SQLite appends to
  // existing logs whereas JSONL overwrites them; neither is safe to reuse.
  if (await store.getState(sessionId) || await store.countSessionLog(previous) || await store.countSessionLog(current)) {
    throw new Error('Conversation history already exists')
  }
  const created: string[] = []
  try {
    created.push(previous)
    await store.createSessionLog(previous, [start])
    let count = 0
    for await (const batch of seed.history) {
      await store.appendMessages(previous, batch.map(({ role, content, timestamp }) => ({
        role, content, timestamp: timestamp ?? start.timestamp,
      })))
      count += batch.length
    }
    const summary = seed.summary(previous)
    if (!count || !summary.trim()) throw new Error('Empty conversation handoff')
    created.push(current)
    await store.createSessionLog(current, [{ sessionId, physicalIdVersion: state.physicalIdVersion,
      previous_physical_id: previous, timestamp: start.timestamp, summary_context: summary }])
    await seed.assertCurrent()
    state.segmentIndex = 1
    state.lastActivityAt = start.timestamp
    state.lastKnownTokens = 0
    state.executionStatus = 'completed'
    try { await store.saveState(sessionId, state) }
    catch (error) {
      // A lost acknowledgement must not strand a durable pointer without logs.
      const saved = await store.getState(sessionId).catch(() => undefined)
      if (saved?.segmentIndex === 1 && saved.physicalIdVersion === 2) return
      if (saved !== null) created.length = 0
      throw error
    }
  } catch (error) {
    const failures: unknown[] = [error]
    for (const id of created.reverse()) {
      try { await store.deleteSessionLog(id) } catch (cleanup) { failures.push(cleanup) }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Conversation handoff and cleanup failed')
    throw error
  }
}
