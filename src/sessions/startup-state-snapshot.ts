import type { SessionState, SessionStore } from './session-store.ts'

export function assertStatesOwnership(states: Record<string, SessionState>, projectId: string): void {
  for (const state of Object.values(states)) {
    if (state.projectId !== projectId) {
      throw new Error(`Session ${state.sessionId} does not belong to project ${projectId}`)
    }
  }
}

/** Loading a Project never adopts an unowned or foreign session. */
export async function assertSessionProjectOwnership(store: SessionStore, projectId: string): Promise<void> {
  return checkOwnership(store, projectId, await store.listAllStates())
}

async function checkOwnership(store: SessionStore, projectId: string, states: Record<string, SessionState>): Promise<void> {
  assertStatesOwnership(states, projectId)
  for (const ref of await store.listArchiveReferences?.() ?? []) {
    if (ref.projectId !== projectId) throw new Error('Archived session does not belong to project ' + projectId)
  }
}

/** Explicit startup-only snapshot. Never a process-global or steady-state cache. */
export function startupStateSnapshot(store: SessionStore, initial?: Record<string, SessionState>, ownership: 'copy' | 'transfer' = 'copy') {
  let enabled = true
  let generation = 0
  // Only the host's single-use handoff transfers ownership. Public reads
  // always receive isolated copies, including the first migration consumer.
  let snapshot = ownership === 'transfer' || initial === undefined ? initial : structuredClone(initial)
  let loading: Promise<Record<string, SessionState>> | undefined
  const clear = () => { generation++; snapshot = undefined; loading = undefined }
  const close = () => { enabled = false; clear() }
  const wrapped = new Proxy(store, {
    get(target, property) {
      if (property === 'listAllStates') return async () => {
        if (!enabled) return target.listAllStates()
        if (snapshot) return structuredClone(snapshot)
        const version = generation
        const pending = loading ??= target.listAllStates()
        try {
          const states = await pending
          if (enabled && version === generation) snapshot = structuredClone(states)
          return structuredClone(states)
        } finally { if (loading === pending) loading = undefined }
      }
      const value = Reflect.get(target, property, target)
      if (typeof value === 'function' && (property === 'saveState' || property === 'deleteState' || property === 'archiveState' || property === 'init' || property === 'close')) {
        return (...args: unknown[]) => {
          // Even failed mutations end reuse; an older read cannot refill it.
          close()
          return value.apply(target, args)
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  // Only validation may read the private snapshot directly. On a miss use
  // the normal loading/invalidation path; archive references are always live.
  const assertOwnership = (projectId: string): Promise<void> => snapshot
    ? checkOwnership(wrapped, projectId, snapshot)
    : assertSessionProjectOwnership(wrapped, projectId)
  return { store: wrapped, close, assertOwnership }
}
