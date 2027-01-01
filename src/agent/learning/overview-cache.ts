import type { LearningSource } from './ledger.ts'
import { isLearningSourceEligible, learningSourceFingerprint } from './source-eligibility.ts'
import type { SessionReader } from '../../sessions/ports.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'

/** Only the last small physical overview of an active reflection. No full views,
 * cross-attempt sharing, disk cache or tool payloads. Called after VFS actor and
 * alias checks. Misses always go through the normal getHistory ownership check. */
export class ReflectionOverviewCache {
  private attempt?: { actor: string; sources: Map<string, LearningSource>; last?: { key: string; text: string } }
  constructor(private sessions: Pick<SessionReader, 'getSessionState' | 'isManagedConversation'> & { isSessionBusy(id: string): boolean }, private project: string) {}

  open(actor: string, sources: LearningSource[]) {
    this.attempt = { actor, sources: new Map(sources.map(source => [source.physicalId, source])) }
  }
  close(actor: string) {
    if (this.attempt?.actor === actor) this.attempt = undefined
  }

  lookup(actor: string, physical: string) {
    const attempt = this.attempt
    if (attempt?.actor !== actor) return
    const source = attempt.sources.get(physical)
    if (!source) return
    const version = () => {
      const state = this.sessions.getSessionState(source.sessionId)
      if (!state || state.sessionId !== source.sessionId || state.projectId !== this.project || source.segmentIndex > state.segmentIndex
        || physicalSessionId(state, source.segmentIndex) !== physical || this.sessions.isSessionBusy(source.sessionId)
        || !isLearningSourceEligible(state, id => this.sessions.getSessionState(id), id => this.sessions.isManagedConversation(id), this.project)) return
      return physical + '\0' + learningSourceFingerprint(state)
    }
    const key = version()
    if (!key) { attempt.last = undefined; return }
    return {
      hit: attempt.last?.key === key ? attempt.last.text : undefined,
      store: (text: string) => {
        if (this.attempt === attempt && Buffer.byteLength(text) <= 2 * 1024 * 1024 && version() === key) attempt.last = { key, text }
      },
    }
  }
}
