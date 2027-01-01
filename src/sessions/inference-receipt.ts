import type { InferenceSettings } from '../agent/llm-config.ts'
import type { SessionState } from './session-store.ts'

/** buildSession folds role settings into config; omitted fields still inherit runtime defaults. */
export function inferenceReceipt(
  sessions: { getSessionInferenceDefaults?(sessionId: string): InferenceSettings | null | undefined },
  state: SessionState | null,
) {
  const actual = state?.executionInference
  if (actual) return { model: actual.model, effort: actual.reasoningEffort ?? null }
  const defaults = state && sessions.getSessionInferenceDefaults?.(state.sessionId)
  return {
    model: state?.config?.model ?? defaults?.model ?? null,
    effort: state?.config?.reasoningEffort ?? defaults?.reasoningEffort ?? null,
  }
}
