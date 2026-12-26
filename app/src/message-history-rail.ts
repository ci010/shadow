// Markers and mounted message rows are both ordered. A group starts at its
// first member; assistant-only stretches belong to the preceding marker.
export function historyOrdinal(length: number, valueAt: (ordinal: number) => number, target: number): number {
  let lo = 0, hi = length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (valueAt(mid) <= target) lo = mid + 1
    else hi = mid
  }
  return length ? Math.max(0, lo - 1) : -1
}

// Keep the reading position away from the rail's faded edges. At either
// end, clamping also reveals the first/last marker and disables that fade.
export function historyRailTop(center: number, height: number, content: number): number {
  return Math.max(0, Math.min(content - height, center - height / 2))
}

export const markerHeight = 15
export const railPadding = 5
// A 340px rail fits 23 markers. Shift in half-page steps to keep a buffer
// on both sides without patching Vue's list on every scroll event.
export function railWindowStart(scrollTop: number): number {
  return Math.max(0, Math.floor(scrollTop / markerHeight / 12) * 12 - 12)
}

export function railWindow(length: number, start: number, current: number, focused: number): number[] {
  const first = Math.min(start, Math.max(0, length - 60))
  const end = Math.min(length, first + 60)
  const ordinals = Array.from({ length: end - first }, (_, i) => first + i)
  // Keep the actual focus target and aria-current mounted even when a user
  // browses the rail independently of the conversation.
  for (const i of [current, focused]) {
    if (i >= 0 && i < length && (i < first || i >= end) && !ordinals.includes(i)) ordinals.push(i)
  }
  return ordinals.sort((a, b) => a - b)
}
