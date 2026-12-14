import { shallowRef } from 'vue'
import { isGenerationEvent, isGenerationPreview, previewLimits, type GenerationPreview } from '../../src/shared/generation-preview.ts'

function identity(value: Pick<GenerationPreview, 'responseId' | 'attemptId'>): string {
  return JSON.stringify([value.responseId, value.attemptId])
}

/** Ephemeral, scoped to one chat subscription. Never participates in history merges. */
export function createGenerationFeed() {
  const current = shallowRef<GenerationPreview | null>(null)
  const retired = new Set<string>()

  function clear() {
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
      if (value.sequence < previous.sequence) return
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
      if (identity(value) === identity(previous) && value.sequence >= previous.sequence) clear()
      return
    }
    const next = value.preview
    // A missing batch must not splice unrelated fragments. Wait for a full snapshot.
    if (identity(previous) !== identity(next) || next.turnId !== previous.turnId || next.sequence !== previous.sequence + 1) return
    if (previous.text.length + next.text.length > previewLimits.text || previous.summary.length + next.summary.length > previewLimits.summary) return
    current.value = { ...next, text: previous.text + next.text, summary: previous.summary + next.summary }
  }

  function reset() {
    current.value = null
    retired.clear()
  }

  return { current, event, snapshot, clear, reset }
}

/** Split only block fences, including an unfinished final block. Content remains literal. */
export function previewBlocks(text: string) {
  const blocks: { code: boolean; text: string }[] = []
  let start = 0
  let fence = ''
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)\n?/gm)) {
    const marker = match[1]
    if (fence && (!marker.startsWith(fence) || match[2].trim())) continue
    if (match.index > start) blocks.push({ code: !!fence, text: text.slice(start, match.index) })
    fence = fence ? '' : marker
    start = match.index + match[0].length
  }
  if (start < text.length) blocks.push({ code: !!fence, text: text.slice(start) })
  return blocks
}
