import { getTracer } from '../otel/tracing.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionState } from './session-store.ts'

/** Structural evidence only: never record plan text, questions, answers or errors. */
export function recordFollowUpDecision(state: SessionState, decision: 'scheduled' | 'claimed' | 'cancelled' | 'superseded' | 'paused' | 'final_allowed' | 'final_blocked', pendingQuestion?: boolean): void {
  const span = getTracer().startSpan('session.follow_up.decision', { attributes: {
    sessionId: state.sessionId, physicalSessionId: physicalSessionId(state),
    'follow_up.evidence_version': 1,
    'follow_up.decision': decision,
    'follow_up.completed': state.completed === true,
    'follow_up.plan': state.followUp === undefined ? 'absent' : state.followUp === null ? 'disabled' : 'set',
    'follow_up.phase': state.sessionFollowUp?.phase ?? 'unknown',
    ...(state.sessionFollowUp ? { 'follow_up.input_id': state.sessionFollowUp.inputId,
      'follow_up.due_at': state.sessionFollowUp.dueAt, 'follow_up.wakes': state.sessionFollowUp.wakes } : {}),
    ...(pendingQuestion === undefined ? {} : { 'follow_up.pending_question': pendingQuestion }),
  } })
  span.end()
}
