import type { RealtimeSessionChange } from '../realtime/protocol.ts'

const summaryDependencies = {
  history: false, work: false, 'follow-up': false,
  metadata: true, activity: true, 'background-tasks': true, 'scheduled-tasks': true,
} satisfies Record<RealtimeSessionChange, boolean>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Hints narrow reads, never authorize them. Legacy/unknown hints remain broad
 * so mixed versions cannot silently lose updates. */
function affects(changes: unknown, resource?: RealtimeSessionChange): boolean {
  if (!Array.isArray(changes) || !changes.length) return true
  for (const change of changes) {
    if (typeof change !== 'string' || !Object.hasOwn(summaryDependencies, change)) return true
    if (resource === undefined ? summaryDependencies[change as RealtimeSessionChange] : change === resource) return true
  }
  return false
}

export function affectsSessionResource(payload: unknown, sessionId: string | undefined, resource: RealtimeSessionChange): boolean {
  if (!isRecord(payload) || payload.event !== 'invalidate') return false
  if (sessionId !== undefined && payload.sessionId !== undefined && payload.sessionId !== sessionId) return false
  return affects(payload.changes, resource)
}

/** Summary consumes metadata (including first-message titles), scheduling and
 * waiting dependencies. Direct activity events have their own live overlay. */
export function affectsSessionSummary(payload: unknown): boolean {
  if (!isRecord(payload)) return true
  if (payload.event === 'activity') return false
  return payload.event !== 'invalidate' || affects(payload.changes)
}
