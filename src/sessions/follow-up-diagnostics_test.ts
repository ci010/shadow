import assert from 'node:assert/strict'
import test from 'node:test'
import { initializeNodeTelemetry } from '../otel/runtime.ts'
import { OtelStore } from '../otel/store.ts'
import { recordFollowUpDecision } from './follow-up-diagnostics.ts'
import type { SessionState } from './session-store.ts'

test('follow-up decision telemetry retains only structural evidence, with segment ownership', async () => {
  const store = new OtelStore(':memory:')
  const telemetry = initializeNodeTelemetry(store)
  try {
    const state: SessionState = { sessionId: 'web:case', segmentIndex: 2, completed: false,
      followUp: { next: 'sensitive user plan', after: 5 },
      sessionFollowUp: { phase: 'self_check', inputId: 'wake-id', startedAt: 10, dueAt: 0, wakes: 1 } }
    for (const decision of ['scheduled', 'claimed', 'cancelled', 'superseded', 'paused', 'final_allowed', 'final_blocked'] as const) {
      recordFollowUpDecision(state, decision, false)
    }
    const result = store.querySessionSpans({ sessionId: 'web:case', physicalSessionId: 'web_case-2', limit: 500 })
    assert.equal(result.entries.length, 7)
    assert.ok(result.entries.every(span => span.attributes['follow_up.pending_question'] === 'false'))
    assert.ok(result.entries.every(span => span.attributes['follow_up.phase'] === 'self_check'))
    assert.equal(store.querySessionSpans({ sessionId: 'other', limit: 500 }).entries.length, 0)
    assert.equal(store.querySessionSpans({ sessionId: 'web:case', physicalSessionId: 'web_case-1', limit: 500 }).entries.length, 0)
    assert.ok(!JSON.stringify(result).includes('sensitive user plan'))
    assert.equal(state.followUp?.next, 'sensitive user plan')
    assert.equal(state.sessionFollowUp?.wakes, 1)
  } finally {
    await telemetry.shutdown()
    store.close()
  }
})
