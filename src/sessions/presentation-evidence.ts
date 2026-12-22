import type { SessionState, SessionStore } from './session-store.ts'
import { hasTruncatedLegacyHistory, physicalSessionId } from './session-identity.ts'
import type { PresentationSource } from '../projects/presentation-contract.ts'
import { isLightweightTopic } from './lightweight-topic.ts'

// SessionManager stamps user message admission, not session/event delivery.
// This admits a candidate; it does not establish authorship of any log record.
function hasHumanAdmission(state: SessionState): boolean {
  const at = state.lastUserMessageAt
  return typeof at === 'string' && at.length === 24 && Date.parse(at) <= Date.now()
    && new Date(at).toISOString() === at
}

// BaseSession persists this marker from the input source and original body,
// separately from rendered text (which may include host-added context).
function directWebText(record: Record<string, unknown>, sessionId: string): string | undefined {
  const input = record.direct_input as import('./session-store.ts').StoredMessage['direct_input']
  const source = input?.profileSource
  if (input?.sessionId !== sessionId || typeof input.id !== 'string' || !input.id.trim()
    || source?.channel !== 'web' || source.senderId !== 'web-user' || source.channelAddress !== undefined
    || typeof input.text !== 'string' || typeof input.at !== 'string' || !Number.isFinite(Date.parse(input.at))) return
  // Web appends resolved references before delivery. Their snapshots may
  // contain other conversations' metadata; never attribute those to the user.
  return input.text.split('\n\n<workflow-reference-context>', 1)[0]
}

/** The same live source must be admissible for selection, evidence and commit. */
export function isPresentationTopic(state: SessionState, projectId: string | undefined): boolean {
  return !!projectId && state.projectId === projectId && state.sessionId.startsWith('web:chat-')
    && isLightweightTopic(state) && !state.parentSessionId && !state.automaticWork && !state.statePersistence
    && !state.channelBoundary && !state.channelSource && !state.serviceGeneration
    && !state.retirement && !hasTruncatedLegacyHistory(state)
    && (state.createdBySessionId === undefined || (!!state.createdBySessionId && !state.parent && hasHumanAdmission(state)))
}

/** Own physical segments only, never inherited forks, reasoning, tool traces or child logs.
 * Record offsets count ALL raw records, preserving exact JSONL/SQLite provenance.
 * Legacy untagged user records are omitted rather than promoted to human authority.
 */
export async function readPresentationEvidence(store: Pick<SessionStore, 'readSessionLog'>, state: SessionState,
  signal: AbortSignal): Promise<{ sources: PresentationSource[]; partial: boolean }> {
  if (!isPresentationTopic(state, state.projectId)) return { sources: [], partial: true }
  const selected: PresentationSource[] = []
  let partial = state.segmentIndex >= 8, scanned = 0
  const first = Math.max(0, state.segmentIndex - 7)
  for (let segment = first; segment <= state.segmentIndex; segment++) {
    const physicalId = physicalSessionId(state, segment)
    let index = 0
    for await (const record of store.readSessionLog(physicalId)) {
      signal.throwIfAborted()
      const id = `record:${index++}`
      if (++scanned > 20000) { partial = true; break }
      if (record.name && String(record.name).startsWith('__')) continue
      let kind: PresentationSource['kind'] | undefined
      let text = ''
      if (state.createdBySessionId) {
        // No takeover timestamp is persisted. Require per-record provenance
        // even after the first human turn, never a textual sender imitation.
        if (record.role !== 'user') continue
        text = directWebText(record, state.sessionId) ?? ''
        if (!text) { partial = true; continue }
        kind = 'human'
      } else if (record.role === 'user') {
        const content = record.content
        // Only a separate runtime-written human sender envelope establishes participation.
        if (!Array.isArray(content) || content[0]?.type !== 'text') continue
        const envelope = String(content[0].text ?? '')
        if (!/^<sender\s[^>]*\/>$/.test(envelope)) continue
        if (/\ssource="session"/.test(envelope)) kind = 'report'
        else if (/\schat="(?:direct|group)"/.test(envelope)) kind = 'human'
        else continue
        text = content.slice(1).filter(part => part.type === 'text').map(part => String(part.text ?? '')).join('\n')
      } else if (record.role === 'assistant' && !(Array.isArray(record.tool_calls) && record.tool_calls.length)) {
        const context = record.responseContext as { userInvolved?: boolean } | undefined
        // Runtime-tagged parent responses can contain material autonomous choices.
        // They remain model evidence, never human direction or acceptance.
        if (typeof context?.userInvolved !== 'boolean') continue
        kind = 'assistant'
        text = typeof record.content === 'string' ? record.content : ''
      }
      if (!kind || !text.trim()) continue
      if (text.length > 4000) partial = true
      selected.push({ sessionId: state.sessionId, physicalId, id, kind, text: text.slice(0, 4000),
        ...(typeof record.timestamp === 'string' ? { at: record.timestamp } : {}) })
      if (selected.length > 80) {
        // Worker traffic must not evict the user's original goal or latest
        // correction before the organizer even has a chance to prioritize them.
        const first = selected.findIndex(s => s.kind === 'human')
        const latest = selected.findLastIndex(s => s.kind === 'human')
        selected.splice(selected.findIndex((_, i) => i !== first && i !== latest), 1)
        partial = true
      }
    }
    if (scanned > 20000) break
  }
  return { sources: selected, partial }
}
