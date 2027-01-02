import { sessionTopic } from './session-metadata.ts'
import { createHash } from 'node:crypto'
import type { SessionState } from './session-store.ts'

/** Ordinary conversations are topics by identity, never inferred from similar titles. */
export function isLightweightTopic(state: SessionState): boolean {
  return !state.realtimeHub && (state.mode ?? 'session') === 'session' && !state.automation &&
    !['work-organizer', 'work-observer', 'reflector', 'soul-reflector', 'encapsulator'].includes(state.agentType ?? '')
}
export const sessionTopicKey = (id: string) => `session:${id}`
/** Separate numeric domain from legacy hashes. Activity and segment rolls are
 * evidence freshness signals, not new intent. lastUserMessageAt is persisted
 * on actual message admission, independently of topic/focus changes. */
export function sessionTopicSequence(state: SessionState): number {
  return 2 ** 48 + Number.parseInt(createHash('sha256').update(JSON.stringify([
    state.sessionId, state.name, state.focus ?? '', state.topic, state.generatedTitle,
    sessionTopic(state), state.completed ?? false, state.lastUserMessageAt,
    // Revisit takeover cards once under the direct-reply evidence policy and
    // once if a run covered a new request before its reply settled. This bit
    // is a freshness hint only; later background finals must not cause churn.
    ...(state.createdBySessionId && state.lastUserMessageAt && state.sessionId.startsWith('web:chat-')
      ? ['direct-reply-v1', state.finalReplyTimes?.some(at => at >= state.lastUserMessageAt!) ?? false] : []),
  ])).digest('hex').slice(0, 12), 16) + 1
}

/** Read-only bridge. Do not acknowledge a just-admitted message whose turn
 * hasn't yet advanced the old activity timestamp. */
export function legacySessionTopicSequence(state: SessionState): number | undefined {
  if (state.lastUserMessageAt && !(Date.parse(state.lastUserMessageAt) <= Date.parse(state.lastActivityAt ?? ''))) return

  return Number.parseInt(createHash('sha256').update(JSON.stringify([
    state.sessionId, state.name, state.focus, state.topic, state.generatedTitle,
    state.completed, state.lastActivityAt, state.segmentIndex,
  ])).digest('hex').slice(0, 12), 16) + 1
}
export function sessionTopicFocus(state: SessionState): string {
  return state.focus || sessionTopic(state)
}
export function sessionTopicTitle(state: SessionState): string {
  return sessionTopic(state) || state.sessionId
}
