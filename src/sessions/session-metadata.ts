import { isOwnerSession } from './owner-policy.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { parseSessionFollowUpState } from './session-store.ts'
import type { SessionFollowUp, SessionState } from './session-store.ts'

/** Canonical topic with read-only fallbacks for ordinary historical titles. */
export function sessionTopic(state: Pick<SessionState, 'name' | 'topic' | 'generatedTitle' | 'chatName'>): string {
  return state.topic ?? state.name ?? state.generatedTitle ?? state.chatName ?? ''
}

export function parseSessionFocus(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4000) throw new TypeError('Focus must be text of at most 4000 characters')
  return value.trim()
}

export function canUseSessionNotes(state: SessionState, projectId: string | undefined): boolean {
  return !!projectId && isOwnerSession(state, projectId) && !state.channelSource && !state.channelBoundary
    && !state.serviceGeneration && !state.automaticWork && !state.automationReplyTo && !state.retirement
    && !state.task && !state.parentToolCallId
}

/** Explicit self reads/writes and automatic reminders use the same turn scope. */
export function isSessionNotesTurn(state: SessionState, context: ExecutionContext): boolean {
  return context.sessionId === state.sessionId && canUseSessionNotes(state, context.projectId)
    && context.channel === 'web' && !context.isGroup && !context.channelAddress && !context.memoryAccess
    && context.tools.executionMode === 'session' && context.inputSource === 'user'
}

export function parseSessionNotes(value: unknown): string | undefined {
  if (value === null) return undefined
  const text = typeof value === 'string' ? value.trim() : undefined
  if (text === undefined || text.length > 2000) throw new TypeError('sessionNotes must be null or text of at most 2000 characters')
  return text || undefined
}

export function parseSessionFollowUp(value: unknown): SessionFollowUp | null {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'next' && key !== 'after')) {
    throw new TypeError('Follow-up must be null or an object with next and after')
  }
  const { next, after } = value as Record<string, unknown>
  const text = typeof next === 'string' ? next.trim() : ''
  if (!text || text.length > 2000) throw new TypeError('Follow-up next must be nonempty text of at most 2000 characters')
  if (typeof after !== 'number' || !Number.isInteger(after) || after < 5 || after > 86400) {
    throw new TypeError('Follow-up after must be an integer from 5 to 86400 seconds')
  }
  return { next: text, after }
}

/** Normalize private notes and follow-up fields shared by both durable stores. */
export function parseStoredSelfMetadata(state: { sessionNotes?: unknown; followUp?: unknown; sessionFollowUp?: unknown }): Pick<SessionState, 'sessionNotes' | 'followUp' | 'sessionFollowUp'> {
  return {
    ...(state.sessionNotes === undefined ? {} : { sessionNotes: parseSessionNotes(state.sessionNotes) }),
    ...(state.followUp === undefined ? {} : { followUp: parseSessionFollowUp(state.followUp) }),
    ...(state.sessionFollowUp === undefined ? {} : { sessionFollowUp: parseSessionFollowUpState(state.sessionFollowUp) }),
  }
}

/** Empty focus is intentional: display consumers fall back to the topic. */
export function selfSessionMetadata(state: SessionState) {
  return {
    topic: sessionTopic(state),
    focus: state.focus ?? '',
    ...(state.sessionNotes && canUseSessionNotes(state, state.projectId) ? { sessionNotes: state.sessionNotes } : {}),
    completed: state.completed ?? false,
    ...(state.followUp === undefined ? {} : { followUp: state.followUp }),
  }
}
