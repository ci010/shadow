import type { SidebarSession } from './folders-sidebar.ts'

/** Live inventories are replaced as a unit, shared between panes. Never proxy
 * or mutate every row just to apply a handful of changes in call activity. */
export function withCallActivity(sessions: SidebarSession[], stages: Record<string, string>): SidebarSession[] {
  let changed: SidebarSession[] | undefined
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i]!
    const stage = stages[session.sessionId]
    if (!stage || !Object.hasOwn(stages, session.sessionId)) continue
    const waitingForCall = stage === 'waiting-for-call'
    if (waitingForCall === session.waitingForCall) continue
    changed ??= sessions.slice()
    changed[i] = { ...session, waitingForCall }
  }
  return changed ?? sessions
}

/** Match Array.find's first-match semantics, including duplicate session IDs.
 * Building inside a computed tracks array replacement, insertion and ID changes.
 */
export function firstSessionIndex<T extends { sessionId: string }>(sessions: readonly T[]): ReadonlyMap<string, T> {
  const index = new Map<string, T>()
  for (const session of sessions) {
    const id = session.sessionId
    if (!index.has(id)) index.set(id, session)
  }
  return index
}

/** A bounded cache for bottom-follow requests after the SAME component commit.
 * No deferred work: callers keep their nextTick, cancellation and reveal ordering.
 * A new commit, user-scroll version, navigation generation or element invalidates it.
 */
export function createCommitBottomScroll() {
  let last: { element: HTMLElement; commit: number; version: number; generation: number; top: number } | undefined
  return (element: HTMLElement, commit: number, version: number, generation: number): number => {
    if (last?.element === element && last.commit === commit && last.version === version && last.generation === generation) return last.top
    element.scrollTop = element.scrollHeight
    const top = element.scrollTop
    const entry = { element, commit, version, generation, top }
    last = entry
    // Only coalesce sibling post-commit callbacks. Later requests must remeasure:
    // images and other browser layout changes need not cause a Vue update.
    queueMicrotask(() => { if (last === entry) last = undefined })
    return top
  }
}
