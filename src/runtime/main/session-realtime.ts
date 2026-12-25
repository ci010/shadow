import type { Bus } from '../../bus/bus.ts'
import { isRuntimeContextEvent } from '../../sessions/runtime-context-contract.ts'
import type { RealtimePublisher } from '../../realtime/hub.ts'

/** Keep cross-session structural facts global. Scoped legacy events may now
 * probe only their owning row, so handoff must not discard its target. */
export function observeSessionInvalidations(bus: Bus, realtime: Pick<RealtimePublisher, 'invalidateSessions'>): () => void {
  const subscriptions: string[] = []
  // Admission can precede persistence. An unnamed conversation gets its fallback
  // title only once the first actual user message is readable from the log.
  subscriptions.push(bus.on('session.message.appended', ({ sessionId, message }) => {
    const canTitle = message.role === 'user' && message.name !== '__compaction_summary__' && !isRuntimeContextEvent(message)
    realtime.invalidateSessions(sessionId, undefined, canTitle ? ['history', 'metadata'] : ['history'])
  }))
  for (const topic of ['session.input.accepted', 'session.handoff', 'session.ended', 'session.renamed', 'session.changed', 'background.task.changed'] as const) {
    subscriptions.push(bus.on(topic, fact => realtime.invalidateSessions(topic === 'session.handoff' ? undefined : fact.sessionId, undefined,
      topic === 'background.task.changed' ? ['background-tasks'] :
        topic === 'session.input.accepted' ? ['history', 'activity'] :
        topic === 'session.renamed' ? ['metadata'] :
        topic === 'session.changed' ? ('metadataOnly' in fact && fact.metadataOnly
          ? ['metadata', 'follow-up'] : ['metadata', 'activity', 'work', 'background-tasks', 'scheduled-tasks', 'follow-up']) : undefined)))
  }
  subscriptions.push(bus.on('session.follow-up.changed', fact => realtime.invalidateSessions(fact.sessionId, undefined, ['follow-up'])))
  subscriptions.push(bus.on('session.turn.finished', fact =>
    realtime.invalidateSessions(fact.sessionId, fact.status === 'completed' ? fact.turnId : undefined,
      ['history', 'metadata', 'work', 'activity', 'follow-up'], fact.finalReply)))
  return () => { for (const subscription of subscriptions) bus.off(subscription) }
}
