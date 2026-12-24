import { parseFinalReplyTimes, type SessionState, type SessionStore, type StoredMessage } from './session-store.ts'
import { isRuntimeContextEvent } from './runtime-context-contract.ts'
import type { ChatMessage } from '../providers/provider.ts'
import { parseResponseContext } from './response-context.ts'
import { parseTokenUsage } from './usage.ts'
import { z } from 'zod'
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

// usageProvider writes this between the user/tool results and each model
// response. Permit successful accounting only, never a mixed message/event.
const ms = z.number().finite().nonnegative()
const modelUsage = z.object({
  type: z.literal('model_usage'), id: z.string().uuid(), sessionId: z.string(), timestamp: z.string().datetime(),
  model: z.string().optional(), provider: z.string().optional(), outcome: z.literal('success'),
  usage: z.unknown().refine(value => value === null || !!parseTokenUsage(value)),
  durationMs: ms, firstDispatchMs: ms.optional(), queueMs: ms.optional(), firstTextMs: ms.optional(),
  textObservation: z.enum(['tool_only', 'stream_text', 'stream_no_text', 'nonstream', 'unknown']),
  attempts: z.array(z.object({
    outcome: z.enum(['success', 'failure', 'cancelled']), durationMs: ms, mode: z.enum(['stream', 'nonstream']).optional(),
    firstTextMs: ms.optional(), headersMs: ms.optional(), firstToolMs: ms.optional(), maxTextGapMs: ms.optional(),
    generationMs: ms.optional(), outputTokens: z.number().int().nonnegative().optional(),
  }).strict()).optional(),
}).strict()

// BaseSession writes decision_input before starting a user message (not a
// steer), direct_input on its persisted body and finalReplyTimes only after
// accepting a final card. No single one of those identifies a direct reply.
// Follow only one uninterrupted, same-segment user-origin inference chain.
function directReplyReader(sessionId: string, finals: Set<string>) {
  let decision: Pick<NonNullable<StoredMessage['direct_input']>, 'id' | 'at' | 'text'> | undefined
  let turn: { start: number; id?: string; iteration: number; pending: Set<string> } | undefined
  return (record: Record<string, unknown>, human: boolean): string | undefined => {
    if (isRuntimeContextEvent(record as unknown as ChatMessage)) return
    const previous = decision
    decision = undefined
    const current = turn
    turn = undefined // Every unknown record, including callbacks and hidden inputs, breaks continuity.
    if (record.decision_input && Object.keys(record).length === 1) {
      decision = record.decision_input as typeof previous
      return
    }
    const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
    if (human) {
      const input = record.direct_input as NonNullable<StoredMessage['direct_input']>
      if (previous && previous.id === input.id && previous.at === input.at && previous.text === input.text
        && (record.name === undefined || record.name === 'web-user')
        && !record.channel_receipt && !record.channel_input_id && at >= Date.parse(input.at)) {
        turn = { start: at, iteration: 0, pending: new Set() }
      }
      return
    }
    if (!current) return
    if (record.type === 'model_usage' && record.sessionId === sessionId && !current.pending.size
      && at >= current.start && modelUsage.safeParse(record).success) {
      turn = current
      return
    }
    if (record.role === 'tool' && typeof record.tool_call_id === 'string' && current.pending.delete(record.tool_call_id)) {
      turn = current
      return
    }
    if (!record.role && current.pending.size && Object.keys(record).length === 1 && record.file_change) {
      turn = current
      return
    }
    if (record.role !== 'assistant' || record.name || current.pending.size || !(at >= current.start)) return
    const context = parseResponseContext(record.responseContext)
    if (context?.source.kind !== 'user' || !context.userInvolved || !/^[0-9a-f]{12}$/.test(context.turnId)
      || (current.id && current.id !== context.turnId) || context.responseId !== `${context.turnId}:${current.iteration}`) return
    const calls = record.tool_calls
    if (calls !== undefined && !Array.isArray(calls)) return
    if (calls?.length) {
      for (const call of calls) {
        if (typeof call?.id !== 'string' || !call.id || current.pending.has(call.id)) return
        current.pending.add(call.id)
      }
      turn = { ...current, id: context.turnId, iteration: current.iteration + 1 }
      return
    }
    if (typeof record.timestamp === 'string' && finals.has(record.timestamp) && typeof record.content === 'string') return record.content
  }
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
  signal: AbortSignal): Promise<{ sources: PresentationSource[]; partial: boolean; takeover?: true }> {
  if (!isPresentationTopic(state, state.projectId)) return { sources: [], partial: true }
  const selected: PresentationSource[] = []
  const finals = state.createdBySessionId ? new Set(parseFinalReplyTimes(state.finalReplyTimes)) : undefined
  let partial = state.segmentIndex >= 8, scanned = 0
  const first = Math.max(0, state.segmentIndex - 7)
  for (let segment = first; segment <= state.segmentIndex; segment++) {
    const physicalId = physicalSessionId(state, segment)
    let index = 0
    const reply = finals ? directReplyReader(state.sessionId, finals) : undefined
    // A silently skipped malformed record might have been a turn boundary.
    for await (const record of store.readSessionLog(physicalId, finals?.size ? { strict: true } : undefined)) {
      signal.throwIfAborted()
      const id = `record:${index++}`
      if (++scanned > 20000) { partial = true; break }
      const hidden = record.name && String(record.name).startsWith('__')
      let kind: PresentationSource['kind'] | undefined
      let text = ''
      if (reply) {
        const human = !hidden && record.role === 'user' ? directWebText(record, state.sessionId) : undefined
        const report = reply(record, !!human?.trim())
        if (human) { kind = 'human'; text = human }
        else if (report) { kind = 'assistant'; text = report }
        else if (record.role === 'user' && !hidden) partial = true
      } else if (hidden) continue
      else if (record.role === 'user') {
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
  return state.createdBySessionId ? { sources: selected, partial, takeover: true } : { sources: selected, partial }
}
