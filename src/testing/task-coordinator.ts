import type { SystemEvent } from '../events/types.ts'
import type { SessionMessageInput, SessionTurnFact } from '../sessions/input.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { TaskCoordinator, type TaskHost } from '../sessions/task-coordinator.ts'
import { createTaskLifecycle } from '../sessions/task-lifecycle.ts'

/** In-memory host; run admission and provider execution are outside the coordinator. */
export function taskFixture(mode: 'parent' | 'agent' = 'agent') {
  const owner = 'web:owner', id = 'virtual:worker'
  const worker: SessionState = {
    sessionId: id, segmentIndex: 0, mode: 'task', executionStatus: 'completed', reportTo: owner,
    task: { ...createTaskLifecycle({ creatorSessionId: owner, workerSessionId: id }), version: 1,
      activeRunId: 'run', reportedRunIds: [], workflow: { mode, maxRounds: 3, agentType: 'verify',
        assignment: 'Inspect remote files', criteria: 'Correct files' } },
  }
  const states: Record<string, SessionState> = {
    [owner]: { sessionId: owner, segmentIndex: 2, mode: 'session' }, [id]: worker,
  }
  const events: SystemEvent[] = []
  const deliveries: { id: string; input: SessionMessageInput }[] = []
  const host: TaskHost = {
    store: { async saveState() {}, async *readSessionLog() {} }, state: key => states[key],
    stopped: () => false, deleting: () => false, active: () => false, preparing: () => false,
    cancel() {}, resetAdmission() {}, locked: (_, run) => run(), changed() {}, afterReport() {},
    async emit(event) { events.push({ ...event, timestamp: new Date().toISOString() }) },
    async buildReviewer(key, parent, fields) { states[key] = { sessionId: key, parent, segmentIndex: 0, ...fields } },
    async deliver(key, input) { deliveries.push({ id: key, input }) },
    async settleTeam() { throw new Error('Unexpected team task') },
  }
  const tasks = new TaskCoordinator(host)
  function fact(sessionId = id, runId = 'run'): SessionTurnFact {
    return { sessionId, runId, inputId: 'input', turnId: 'turn', status: 'completed',
      source: { kind: 'session', sessionId: owner }, content: 'Submission' }
  }
  return { tasks, host, owner, id, worker, states, events, deliveries, fact }
}
