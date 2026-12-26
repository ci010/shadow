import { computed, nextTick, onScopeDispose, shallowRef, watch, type ComputedRef } from 'vue'

// Positions include the flex gap following each row. Rebuild on structural
// changes or a measurement batch, never on scroll. Only measured keys survive
// a refresh and the cache is scoped to the loaded presentation, not the session.
export class HistoryLayout {
  keys: string[] = []
  index = new Map<string, number>()
  offsets = [0]
  heights = new Map<string, number>()
  gap = 8
  get total() { return this.offsets[this.keys.length]! }

  replace(keys: string[]) {
    if (keys.length === this.keys.length && keys.every((key, i) => key === this.keys[i])) return
    this.keys = keys
    this.index = new Map(keys.map((key, i) => [key, i]))
    for (const key of this.heights.keys()) if (!this.index.has(key)) this.heights.delete(key)
    this.rebuild()
  }
  measure(batch: [string, number][], gap: number) {
    let dirty = this.gap !== gap
    this.gap = gap
    for (const [key, height] of batch) {
      if (!this.index.has(key) || this.heights.get(key) === height) continue
      this.heights.set(key, height)
      dirty = true
    }
    if (dirty) this.rebuild()
  }
  private rebuild() {
    this.offsets = [0]
    for (const key of this.keys) this.offsets.push(this.offsets.at(-1)! + (this.heights.get(key) ?? 120) + this.gap)
  }
  at(y: number) {
    let lo = 0, hi = this.keys.length
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (this.offsets[mid]! <= y) lo = mid
      else hi = mid
    }
    return lo
  }
  // Resolve against the new prefix, falling back to the next surviving row
  // if projection/grouping removed the visible one.
  anchor(y: number, preferred?: string) {
    const keys = this.keys, offsets = this.offsets, start = (preferred === undefined ? undefined : this.index.get(preferred)) ?? this.at(y)
    return () => {
      for (let distance = 0; distance < keys.length; distance++) {
        for (const i of [start + distance, start - distance]) {
          const next = this.index.get(keys[i]!)
          if (next !== undefined) return y + this.offsets[next]! - offsets[i]!
        }
      }
      return y
    }
  }
  window(y: number, height: number, pinned: ReadonlySet<string>) {
    const pad = Math.max(320, height * 0.8)
    const start = this.at(y - pad), end = Math.min(this.keys.length, this.at(y + height + pad) + 1)
    const indices = new Set<number>()
    for (let i = start; i < end; i++) indices.add(i)
    for (const key of pinned) {
      const i = this.index.get(key)
      if (i !== undefined) indices.add(i)
    }
    let cursor = 0
    const rows = [...indices].sort((a, b) => a - b).map(i => {
      // A spacer is itself a flex item, so remove one gap.
      const before = Math.max(0, this.offsets[i]! - cursor - this.gap)
      cursor = this.offsets[i + 1]!
      return { i, before }
    })
    return { rows, after: Math.max(0, this.total - cursor - this.gap) }
  }
}

export function useProgressiveHistory<T>(options: {
  rows: ComputedRef<readonly T[]>
  key: (row: T) => string
  context: () => string
  active: () => boolean
  navigation: () => unknown
  following: () => boolean
  container: () => HTMLElement | undefined
  commit: (position: number | 'bottom') => void
  onSelection: () => void
  onPendingScroll: () => void
}) {
  let layout = new HistoryLayout()
  let height = 480, origin = 0, top = 0
  // Do not choose a new anchor between the estimated prepend and its final
  // measurement. The old first row can start *below* the viewport's top edge
  // (the paging button or a flex gap is visible above it).
  let anchorKey: string | undefined
  let generation = 0, disposed = false, restoring = false
  let pinned = new Set<string>()
  let observer: ResizeObserver | undefined
  let observed = new Set<Element>()
  const plan = shallowRef(layout.window(0, height, pinned))
  const mountedRows = computed(() => plan.value.rows.map(({ i, before }) => ({ row: options.rows.value[i]!, before })))
  const after = computed(() => plan.value.after)

  function update() {
    const y = options.following() ? layout.total - height : top - origin
    const next = layout.window(y, height, pinned), prev = plan.value
    if (next.after !== prev.after || next.rows.length !== prev.rows.length || next.rows.some(({ i, before }, n) =>
      i !== prev.rows[n]!.i || before !== prev.rows[n]!.before)) plan.value = next
  }
  function scroll() {
    const container = options.container()
    if (!container || !options.active()) return
    generation++
    top = container.scrollTop
    anchorKey = layout.keys[layout.at(top - origin + layout.gap)]
    update()
  }
  // Keep only the actual interaction islands, not the entire span between
  // them and the viewport. Keys stay attached to the same Vue fragments.
  function interactions() {
    const doc = options.container()?.ownerDocument
    if (!doc || !options.active() || disposed) return
    const selection = doc.getSelection()
    const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null
    const next = new Set<string>()
    let reading = false
    for (const node of observed) {
      const key = node.getAttribute('data-history-row-key')
      if (!key) continue
      if (range?.intersectsNode(node)) { reading = true; next.add(key) }
      if (node.contains(doc.activeElement) || [...node.querySelectorAll<HTMLMediaElement>('audio, video')]
        .some(media => !media.paused && !media.ended)) next.add(key)
    }
    pinned = next
    if (reading) options.onSelection()
    update()
  }
  function measure() {
    const container = options.container()
    if (disposed || !options.active() || !container?.clientHeight || !container.querySelector) return
    const list = container.querySelector<HTMLElement>('.chat-message-list')
    if (!list) return
    const nodes = [...list.querySelectorAll<HTMLElement>(':scope > [data-history-row-key]')]
    const next = new Set<Element>([container, list, ...nodes])
    for (const node of observed) if (!next.has(node)) observer?.unobserve(node)
    for (const node of next) if (!observed.has(node)) observer?.observe(node)
    observed = next
    height = container.clientHeight
    if (nodes.length) {
      const anchor = layout.anchor(top - origin, anchorKey)
      const first = nodes[0]!
      const gap = parseFloat(getComputedStyle(list).rowGap) || 0
      const before = plan.value.rows[0]?.before ?? 0
      origin = first.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - (before ? before + gap : 0)
      layout.measure(nodes.map(node => [node.dataset.historyRowKey!, node.getBoundingClientRect().height]), gap)
      top = origin + anchor()
    }
    const previous = plan.value
    update()
    // Wait for spacer changes to reach the DOM before clamping scrollTop.
    if (previous !== plan.value) return
    if (options.following()) {
      anchorKey = undefined
      options.commit('bottom')
    } else if (Math.abs(top - container.scrollTop) >= 0.75) options.commit(top)
    top = container.scrollTop
    restoring = false
  }
  watch([options.context, options.rows], ([context, rows], [previous]) => {
    if (previous !== context) {
      generation++
      layout = new HistoryLayout()
      anchorKey = undefined
      top = origin = 0
      pinned.clear()
    } else if (options.active() && !restoring) options.onPendingScroll()
    const anchor = layout.anchor(top - origin, anchorKey)
    layout.replace(rows.map(options.key))
    top = origin + anchor()
    update()
  }, { immediate: true })
  watch(options.following, update)
  // A cached pane can still be connected and scroll while hidden. Its DOM
  // offset is not an input until the retained key has been restored.
  watch(options.active, active => { restoring = active }, { flush: 'sync' })
  watch([options.navigation, options.active, options.container], () => { generation++ }, { flush: 'sync' })
  watch([options.container, options.active], ([container, active], _, cleanup) => {
    if (!container || !active) return
    let frame: number | undefined
    if (typeof ResizeObserver !== 'undefined') observer = new ResizeObserver(() => {
      // Never resize ancestors within a ResizeObserver delivery cycle.
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (!options.active() || disposed || container !== options.container()) return
        const previous = plan.value
        if (!restoring) options.onPendingScroll()
        // A pending gesture may itself switch windows. In that case only
        // measure the incoming rows, in the post-render watcher below.
        if (plan.value === previous) measure()
      })
    })
    const events = ['focusin', 'focusout', 'play', 'pause', 'ended']
    for (const name of events) container.addEventListener?.(name, interactions, true)
    container.ownerDocument?.addEventListener('selectionchange', interactions)
    observed.clear()
    cleanup(() => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      observer?.disconnect()
      observed.clear()
      for (const name of events) container.removeEventListener?.(name, interactions, true)
      container.ownerDocument?.removeEventListener('selectionchange', interactions)
    })
  }, { flush: 'post', immediate: true })
  // A measurement may change the plan while Vue is still flushing post
  // callbacks. Another post watcher in that same flush can see the NEW
  // plan with the OLD DOM. Wait for the entire patch, including children.
  let commit: Promise<void> | undefined
  async function settle() {
    try {
      let rendered: typeof plan.value
      do {
        await nextTick()
        rendered = plan.value
        measure()
      } while (!disposed && rendered !== plan.value)
    } finally {
      commit = undefined
    }
  }
  function schedule() { return commit ??= settle() }
  watch([plan, options.rows, options.container, options.active, options.following], schedule, { flush: 'post' })
  onScopeDispose(() => { disposed = true; generation++ })

  async function reveal(key: string, signal?: AbortSignal) {
    const version = ++generation
    const valid = () => !disposed && version === generation && options.active() && !signal?.aborted && layout.index.has(key)
    await nextTick()
    if (commit) await commit
    if (!valid()) return false
    anchorKey = key
    top = origin + layout.offsets[layout.index.get(key)!]!
    update()
    await schedule()
    return valid() && mountedRows.value.some(({ row }) => options.key(row) === key)
  }
  return { mountedRows, after, reveal, scroll }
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
  entries: readonly { has(index: number): boolean }[]
  after: readonly ReadonlyMap<number, readonly unknown[]>[]
  boundaries: { has(index: number): boolean }
}): { msg: T; idx: number }[] {
  return messages.flatMap((msg, idx) => {
    const projected = projections.entries.some(entries => entries.has(idx))
      || projections.after.some(after => !!after.get(idx)?.length)
    const emptyAssistant = msg.role === 'assistant' && !msg.event && !msg.content.trim() && !msg.media?.length
      && !(msg.reasoningContent || msg.reasoningText || '').trim() && !msg.isError
      && !msg.isSummary && !msg.sessionSource && !msg.commandReceipt
    const emptyTool = !msg.commandReceipt && (msg.event === 'tool_call' || msg.event === 'tool_result')
    return (projected || !emptyAssistant && !emptyTool || projections.boundaries.has(idx)) ? [{ msg, idx }] : []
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
  return rows.find(row => row.idx === anchor)
    ?? rows.find(row => row.idx <= anchor && (groups.get(row.idx)?.end ?? -1) > anchor)
}
