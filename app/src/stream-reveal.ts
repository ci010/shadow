import { onScopeDispose, readonly, ref, watch, type Ref } from 'vue'

const revealMs = 120
const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined

function revealEnd(text: string, cut: number): number {
  if (!graphemes || cut >= text.length) return text.length

  // Prefer finishing an English word, but don't jump across long identifiers or URLs.
  if (/[a-zA-Z]/.test(text[cut - 1])) {
    const tail = /^[a-zA-Z]+/.exec(text.slice(cut, cut + 21))?.[0]
    if (tail && tail.length <= 20) cut += tail.length
  }
  if (cut >= text.length) return text.length

  // Segment only around the proposed cut. Start at a base character so we
  // don't lose the parity of regional indicators or start inside a modifier.
  let start = Math.max(0, cut - 96)
  if (start) {
    const anchor = text.slice(start, cut).search(/[\p{Letter}\p{Number}\p{White_Space}\p{Punctuation}\p{Extended_Pictographic}]/u)
    if (anchor < 0) return text.length
    start += anchor
  }
  const window = text.slice(start, cut + 96)
  const part = graphemes.segment(window).containing(cut - start - 1)
  if (!part) return text.length
  const end = part.index + part.segment.length
  // An unusually long cluster may continue past the window. Don't guess.
  return end >= window.length - 1 && start + window.length < text.length ? text.length : start + end
}

export function useStreamReveal(target: () => string, identity: () => string): Readonly<Ref<string>> {
  const shown = ref(target())
  const motion = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') : undefined
  let latest = shown.value
  let frame: number | undefined
  let started = 0
  let from = 0

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }

  function flush() {
    cancel()
    shown.value = latest
  }

  function skip() {
    return !graphemes || typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function'
      || motion?.matches || (typeof document !== 'undefined' && document.hidden)
  }

  function tick(now: number) {
    frame = undefined
    const elapsed = Math.max(0, now - started)
    if (skip() || elapsed >= revealMs) return flush()
    // Keep the original deadline as chunks arrive. Larger backlogs and
    // dropped frames both increase the distance covered on this frame.
    const cut = from + Math.ceil((latest.length - from) * elapsed / revealMs)
    if (cut > shown.value.length) shown.value = latest.slice(0, revealEnd(latest, cut))
    if (shown.value.length < latest.length) frame = requestAnimationFrame(tick)
  }

  watch([target, identity], ([text, id], [previous, oldId]) => {
    latest = text
    if (!previous || id !== oldId || skip() || !text.startsWith(previous)) return flush()
    if (frame === undefined) {
      started = performance.now()
      from = shown.value.length
      frame = requestAnimationFrame(tick)
    }
  }, { flush: 'sync' })

  function onChange() {
    if (skip()) flush()
  }
  motion?.addEventListener?.('change', onChange)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onChange)
  onScopeDispose(() => {
    cancel()
    motion?.removeEventListener?.('change', onChange)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onChange)
  })
  return readonly(shown)
}
