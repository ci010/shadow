export const PROJECT_TAB_TINT_COUNT = 6

/** Stable, deterministic palette slot (0..5) for a Project ID so each Project group keeps a consistent tint across switches. */
export function projectTabTintIndex(projectId: string): number {
  let hash = 2166136261
  for (let i = 0; i < projectId.length; i++) {
    hash ^= projectId.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % PROJECT_TAB_TINT_COUNT
}
