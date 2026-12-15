import { shallowRef } from 'vue'
import { isGenerationEvent, isGenerationPreview, previewLimits, type GenerationPreview } from '../../src/shared/generation-preview.ts'

function identity(value: Pick<GenerationPreview, 'responseId' | 'attemptId'>): string {
  return JSON.stringify([value.responseId, value.attemptId])
}

/** Ephemeral, scoped to one chat subscription. Never participates in history merges. */
export function createGenerationFeed() {
  const current = shallowRef<GenerationPreview | null>(null)
  const retired = new Set<string>()
  let handoff: ReturnType<typeof setTimeout> | undefined

  // A committed clear precedes the authoritative chat event (or task history
  // refresh). Keep the inert draft visible during that short delivery gap.
  // Aborts, retries and resets must still discard their draft synchronously.
  function awaitReplacement() {
    clearTimeout(handoff)
    handoff = setTimeout(clear, 1500)
  }

  function acceptResponse(keepTools: boolean) {
    if (!keepTools || !current.value?.tools.length) return clear()
    current.value = { ...current.value, text: '', summary: '' }
    awaitReplacement()
  }

  function clear() {
    clearTimeout(handoff)
    handoff = undefined
    if (!current.value) return
    retired.add(identity(current.value))
    if (retired.size > 64) retired.delete(retired.values().next().value!)
    current.value = null
  }

  function snapshot(value: unknown) {
    // A reconnect without preview data is not a terminal event for the attempt.
    if (!isGenerationPreview(value)) { reset(); return }
    const key = identity(value)
    if (retired.has(key)) return
    const previous = current.value
    if (previous && identity(previous) === key) {
      if (handoff !== undefined || value.sequence < previous.sequence) return
    } else clear()
    current.value = value
  }

  function event(value: unknown) {
    if (!isGenerationEvent(value)) return
    if (value.kind === 'reset') { reset(); return }
    if (value.kind === 'snapshot') { snapshot(value.preview); return }
    const previous = current.value
    if (!previous) return
    if (value.kind === 'clear') {
      if (identity(value) === identity(previous) && value.sequence >= previous.sequence) {
        if (value.committed) awaitReplacement()
        else clear()
      }
      return
    }
    if (handoff !== undefined) return
    const next = value.preview
    // A missing batch must not splice unrelated fragments. Wait for a full snapshot.
    if (identity(previous) !== identity(next) || next.turnId !== previous.turnId || next.sequence !== previous.sequence + 1) return
    if (previous.text.length + next.text.length > previewLimits.text || previous.summary.length + next.summary.length > previewLimits.summary) return
    current.value = { ...next, text: previous.text + next.text, summary: previous.summary + next.summary }
  }

  function reset() {
    clear()
    retired.clear()
  }

  const committing = () => handoff !== undefined ? current.value : null
  return { current, event, snapshot, clear, reset, acceptResponse, committing }
}
