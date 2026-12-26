import { computed, nextTick, onScopeDispose, shallowRef, watch, type ComputedRef, type FunctionalComponent } from 'vue'
import type { VirtualizerHandle } from 'virtua/vue'

// Virtua invokes the slot for every buffered row to discover its key, then
// invokes it again in ListItem. Defer the actual subtree to the mounted row.
export const HistoryRow: FunctionalComponent = (_, { slots }) => slots.default?.()

// Leave room for a request and its Vue patch, without pulling a page on
// every small scroll. A lone jump (e.g. Home) has no velocity sample.
export function historyPageLead(height: number, pixels: number, elapsed: number) {
  const speed = elapsed > 0 && elapsed <= 120 ? pixels / Math.max(8, elapsed) : 0
  return Math.max(240, height * 0.75, Math.min(height * 4, speed * 240))
}

// Virtua owns sizing, range selection, recycling and resize/shift compensation.
// Keep conversation policy (reader intent, navigation and interaction keys) here.
export function useProgressiveHistory<T>(options: {
  rows: ComputedRef<T[]>
  key: (row: T) => string
  context: () => string
  active: () => boolean
  navigation: () => unknown
  following: () => boolean
  container: () => HTMLElement | undefined
  commit: (position: number | 'bottom') => void
  onSelection: () => void
  onPendingScroll: () => void
  onCompensation?: (top: number) => void
}) {
  const virtualizer = shallowRef<VirtualizerHandle>()
  const context = computed(options.context)
  const shift = shallowRef(false)
  const startMargin = shallowRef(0)
  const pinned = shallowRef(new Set<string>())
  const target = shallowRef<{ key: string }>()
  const keepMounted = computed(() => {
    const keys = new Set(pinned.value)
    if (target.value) keys.add(target.value.key)
    return keys.size ? options.rows.value.flatMap((row, i) => keys.has(options.key(row)) ? [i] : []) : []
  })
  let generation = 0, disposed = false, restoring = false
  let retainedTop: number | undefined
  function interrupt() {
    generation++
    target.value = undefined
  }
  function scroll() {
    if (target.value) return
    generation++
    retainedTop = options.container()?.scrollTop ?? 0
  }
  watch([context, options.rows], ([id, rows], [oldId, previous]) => {
    shift.value = false
    if (id !== oldId) {
      retainedTop = undefined
      pinned.value = new Set()
      startMargin.value = 0
      return
    }
    if (options.active() && !restoring) options.onPendingScroll()
    // A live append (including draft promotion) must never shift the cache.
    const added = rows.length - previous.length
    if (!options.following() && added > 0 && previous.length) shift.value = options.key(rows[added]!) === options.key(previous[0]!)
  })
  function interactions() {
    const container = options.container(), doc = container?.ownerDocument
    if (!container || !doc || !options.active()) return
    const selection = doc.getSelection()
    const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null
    const next = new Set<string>()
    for (const node of container.querySelectorAll<HTMLElement>('[data-history-row-key]')) {
      const key = node.dataset.historyRowKey!
      if (range?.intersectsNode(node) || node.contains(doc.activeElement) || [...node.querySelectorAll<HTMLMediaElement>('audio, video')]
        .some(media => !media.paused && !media.ended)) next.add(key)
    }
    pinned.value = next
    if (range?.intersectsNode(container)) options.onSelection()
  }
  watch(options.active, active => { restoring = active }, { flush: 'sync' })
  watch([context, options.navigation, options.active, options.container], interrupt, { flush: 'sync' })
  watch([options.container, options.active], ([container, active], _, cleanup) => {
    if (!container || !active) return
    const gestures = ['wheel', 'touchmove', 'pointerdown', 'keydown']
    for (const name of gestures) container.addEventListener?.(name, interrupt, true)
    const events = ['focusin', 'focusout', 'play', 'pause', 'ended']
    for (const name of events) container.addEventListener?.(name, interactions, true)
    container.ownerDocument?.addEventListener('selectionchange', interactions)
    cleanup(() => {
      for (const name of gestures) container.removeEventListener?.(name, interrupt, true)
      for (const name of events) container.removeEventListener?.(name, interactions, true)
      container.ownerDocument?.removeEventListener('selectionchange', interactions)
    })
    if (!options.following() && retainedTop !== undefined) options.commit(retainedTop)
    restoring = false
  }, { flush: 'post', immediate: true })

  // Check for user input before virtua applies its own resize correction.
  function onResize() {
    if (options.active() && !restoring) options.onPendingScroll()
    // While scrolling down, virtua normally keeps the end of a partially
    // visible item in view. A selection inside a growing stream instead
    // belongs to its original text, not the newly appended end of the row.
    const container = options.container()
    const selection = container?.ownerDocument?.getSelection()
    const row = selection && !selection.isCollapsed
      ? selection.anchorNode?.parentElement?.closest('[data-history-row-key]') : null
    if (row && container?.contains(row) && options.active()) {
      const top = row.getBoundingClientRect().top
      const version = generation
      nextTick(() => {
        if (disposed || version !== generation || !options.active() || !container.contains(row)) return
        const delta = row.getBoundingClientRect().top - top
        if (Math.abs(delta) >= 1) options.commit(container.scrollTop + delta)
      })
    }
    void resize()
  }
  async function resize() {
    if (!options.active()) return
    await nextTick()
    const container = options.container()
    if (disposed || !options.active() || !container?.clientHeight) return
    const list = container.querySelector?.<HTMLElement>('.history-virtualizer')
    if (list) {
      const margin = list.offsetTop
      if (startMargin.value && margin !== startMargin.value && !options.following()) {
        options.commit(container.scrollTop + margin - startMargin.value)
      }
      startMargin.value = margin
    }
    if (options.following()) options.commit('bottom')
    retainedTop = container.scrollTop
    // Virtua writes scrollTop in a post-flush effect. Rebase before the
    // browser delivers the resulting scroll, including coalesced input.
    if (!options.following()) options.onCompensation?.(retainedTop)
  }
  watch([options.rows, options.container, options.active, options.following], resize, { flush: 'post' })
  onScopeDispose(() => { disposed = true; generation++ })

  // A frame callback runs before measurement; the next sees the resulting
  // scroll correction and Vue patch. Don't compete with an in-flight jump.
  async function afterMeasurement() {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
  }
  async function reveal(key: string, signal?: AbortSignal) {
    const version = ++generation
    const valid = () => !disposed && generation === version && options.active() && !signal?.aborted
    await nextTick()
    if (!valid()) return false
    const index = options.rows.value.findIndex(row => options.key(row) === key)
    if (index < 0 || !virtualizer.value) return false
    const request = { key }
    target.value = request
    try {
      // A prepend in the same tick (unread paging) may still be shifting
      // the scrollport. Let that shift finish before navigating away from it.
      await afterMeasurement()
      if (!valid() || !virtualizer.value) return false
      const current = options.rows.value.findIndex(row => options.key(row) === key)
      if (current < 0) return false
      options.commit(startMargin.value + virtualizer.value.getItemOffset(current))
      // Wait for the requested row to be measured before locating nested
      // disclosures, ranges or the unread divider within it.
      await afterMeasurement()
      return valid() && options.rows.value.some(row => options.key(row) === key)
    } finally {
      if (target.value === request) target.value = undefined
    }
  }
  return { virtualizer, context, shift, startMargin, keepMounted, reveal, resize: onResize, scroll, navigating: () => !!target.value || restoring }
}

interface PresentationMessage {
  role: string
  content: string
  event?: string
  media?: readonly unknown[]
  reasoningContent?: string
  reasoningText?: string
  isError?: boolean
  isSummary?: boolean
  sessionSource?: unknown
  commandReceipt?: unknown
}
/** Keep source indices and group anchors; skip only rows whose template body is
 * empty. Projection data is always derived from the FULL message collection.
 */
export function historyPresentationRows<T extends PresentationMessage>(messages: readonly T[], projections: {
  groups?: ReadonlyMap<number, { end: number }>
  entries: readonly { has(index: number): boolean }[]
  after: readonly ReadonlyMap<number, readonly unknown[]>[]
  boundaries: { has(index: number): boolean }
}): { msg: T; idx: number }[] {
  let groupEnd = 0
  return messages.flatMap((msg, idx) => {
    const group = projections.groups?.get(idx)
    if (group) groupEnd = group.end
    const projected = group || projections.entries.some(entries => entries.has(idx))
      || projections.after.some(after => !!after.get(idx)?.length)
    const emptyAssistant = msg.role === 'assistant' && !msg.event && !msg.content.trim() && !msg.media?.length
      && !(msg.reasoningContent || msg.reasoningText || '').trim() && !msg.isError
      && !msg.isSummary && !msg.sessionSource && !msg.commandReceipt
    const emptyTool = !msg.commandReceipt && (msg.event === 'tool_call' || msg.event === 'tool_result')
    return (projected || idx >= groupEnd && !emptyAssistant && !emptyTool || projections.boundaries.has(idx)) ? [{ msg, idx }] : []
  })
}

/** Rail decisions may have a synthetic index outside the message array. Resolve
 * their after-projection anchor before looking up a presentation/tool-group row.
 * Undefined leaves already-mounted streaming/unlinked nodes to the caller.
 */
export function historyRevealRow<T extends { idx: number }>(index: number, rows: readonly T[],
  groups: ReadonlyMap<number, { end: number }>,
  after: ReadonlyMap<number, readonly (readonly [number, unknown])[]>,
): T | undefined {
  let anchor = index
  for (const [candidate, decisions] of after) {
    if (decisions.some(([decisionIndex]) => decisionIndex === index)) { anchor = candidate; break }
  }
  // A trailing I/O card may also occupy the nested message's index.
  return rows.find(row => row.idx === anchor || row.idx < anchor && (groups.get(row.idx)?.end ?? -1) > anchor)
}
