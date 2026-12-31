import { createHash } from 'node:crypto'
import type { SessionState } from '../../sessions/session-store.ts'
import { isOwnerSession } from '../../sessions/owner-policy.ts'
import type { ActiveAudit } from './active-audit.ts'
import type { AuditFeedback } from './audit-feedback.ts'
import type { AuditValue } from './audit-value.ts'
import type { ContextReflection } from './context-reflection.ts'
import type { LearningLedger, LearningBatch } from './ledger.ts'
import type { MaintenanceGate } from './maintenance-gate.ts'

export interface AuditSources {
  projectId: string
  lookup(id: string): SessionState | undefined
  owners(): Iterable<string>
  gate: Pick<MaintenanceGate, 'visibilityRevision' | 'hiddenInView' | 'assertView'>
  reflection: Pick<ContextReflection, 'audit' | 'profile'>
  ledger: Pick<LearningLedger, 'auditDreams' | 'outcome' | 'batch'>
  active: Pick<ActiveAudit, 'audit' | 'storageFailures' | 'evicted'>
  feedback: Pick<AuditFeedback, 'audit'>
  value: Pick<AuditValue, 'report'>
}

export function auditOwner(source: Pick<AuditSources, 'projectId' | 'lookup'>, id: string) {
  const state = source.lookup(id)
  if (!state || state.sessionId !== id || !isOwnerSession(state, source.projectId) || state.channelBoundary || state.channelSource
    || state.createdBySessionId || state.automaticWork || state.task || state.automationReplyTo || state.parentToolCallId || state.serviceGeneration || state.retirement) return
  return state
}

type DreamChange = NonNullable<LearningBatch['changes']>[number]
export interface AuditChange {
  id: string; at: number; path: string; sessionId: string; revision: string; previousRevision: string
  source: 'active' | 'dreaming'; evidence: string[]; sourceSessions: string[]; operation: string
  batchId?: string; diff?: string; physicalId?: string; bodyRevision?: string; eventId?: string
  evaluation?: string
}

// Bind feedback to one historical write, not to a mutable path. Ordinal survives capped history eviction.
const key = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
function fromDream(batch: LearningBatch, change: DreamChange, index: number): AuditChange {
  return { ...change, source: 'dreaming', batchId: batch.id,
    id: key('dreaming', batch.id, (batch.changesDropped ?? 0) + index, change.at, change.path, change.revision),
    sourceSessions: [...new Set(batch.inputEvents.filter(input => change.evidence.includes(input.id)).map(input => input.origin))] }
}

/** Fresh synchronous authorized join. No transcript scan, raw file read, model, consumption or recall. */
export function learningSnapshot(source: AuditSources, noteId?: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const view = source.gate.visibilityRevision()
  const owners = new Map<string, SessionState | undefined>()
  const allow = (id: string) => {
    if (!owners.has(id)) owners.set(id, auditOwner(source, id))
    return owners.get(id)
  }
  const hidden = source.gate.hiddenInView()
  const paths = new Map<string, boolean>()
  const visible = (path: string) => {
    if (!paths.has(path)) paths.set(path, !hidden(path))
    return paths.get(path)
  }
  const { markers, attempts, truncated } = source.reflection.audit(id => !!allow(id), noteId)
  const notes = new Map(markers.flatMap(m => m.noteId ? [[m.noteId, m] as const] : []))
  const changes: AuditChange[] = []
  for (const entry of source.active.audit(allow)) {
    if (!visible(entry.path)) continue
    const operation = entry.eventId ? 'logged' : entry.previousRevision === entry.revision ? 'unchanged'
      : entry.previousRevision === 'missing' ? 'created' : entry.previousRevision === 'unknown' ? 'unknown' : 'updated'
    changes.push({ ...entry, operation, id: key('active', entry.id), source: 'active', evidence: [], sourceSessions: [entry.sessionId] })
  }
  const dreams = source.ledger.auditDreams(true, new Set(notes.keys())).flatMap(batch => {
    signal?.throwIfAborted()
    // The journal contains old copies of Note text. Never render them or trust historical authority.
    if (batch.unconfirmedWrite && !visible(batch.unconfirmedWrite.path)) return []
    if (batch.excluded || !batch.inputEvents.length || !batch.inputEvents.every(input => {
      const marker = notes.get(input.id)
      return marker && marker.sessionId === input.origin && input.refs?.includes(`v:sessions/${marker.physicalId}/full`)
    }) || batch.artifacts.some(a => !visible(a.path)) || batch.changes?.some(c => !visible(c.path))) return []
    const writes = batch.changes?.map((change, index) => fromDream(batch, change, index)) ?? []
    changes.push(...writes)
    const receipts = batch.attempts.map(sessionId => ({ sessionId, outcome: source.ledger.outcome(sessionId) ?? null }))
    const outcome = receipts.at(-1)?.outcome
    return [{ id: batch.id, at: Date.parse(batch.createdAt), state: batch.state, parked: !!batch.retry?.paused,
      acknowledged: batch.state === 'done' && (outcome?.status === 'applied' || outcome?.status === 'no_change'),
      status: outcome?.status ?? 'unknown', receipts, retry: batch.retry, hasError: !!batch.error, unconfirmedWrite: batch.unconfirmedWrite,
      inputs: batch.inputEvents.map(item => item.id), reviews: batch.noteReviews ?? [],
      artifacts: batch.artifacts, changes: writes.map(change => change.id), changesDropped: batch.changesDropped ?? 0 }]
  })
  const ids = new Set(changes.filter(c => c.operation !== 'unchanged').map(c => c.id))
  function *authorized() {
    for (const id of source.owners()) {
      const state = allow(id)
      if (state) yield state
    }
  }
  const feedback = source.feedback.audit(authorized(), id => ids.has(id))
  source.gate.assertView(view)
  signal?.throwIfAborted()
  return { markers, attempts, notes, dreams, changes, feedback, ids, truncated, activeEvicted: source.active.evicted, activeStorageFailures: source.active.storageFailures }
}
export type AuditSnapshot = ReturnType<typeof learningSnapshot>

export function changeDiff(source: AuditSources, change: AuditChange) {
  if (!change.batchId) return change.diff
  const batch = source.ledger.batch(change.batchId)
  return batch.changes?.find((item, index) => fromDream(batch, item, index).id === change.id)?.diff
}

const days = { '24h': 1, '7d': 7, '30d': 30 }
export type AuditPeriod = keyof typeof days
export const isAuditPeriod = (s: string): s is AuditPeriod => Object.hasOwn(days, s)
function counts(items: readonly string[]) {
  const by = new Map<string, number>()
  for (const key of items) by.set(key, (by.get(key) ?? 0) + 1)
  return Object.fromEntries(by)
}

/** Only this aggregate is available to routine owner-session observations. Never embed target rows. */
export function auditReport(data: AuditSnapshot, value: AuditSources['value'], period: AuditPeriod, asOf: number, signal?: AbortSignal) {
  const from = asOf - days[period] * 86_400_000
  const within = ({ at }: { at: number }) => at >= from && at < asOf
  const attempts = data.attempts.filter(within), changes = data.changes.filter(within)
  const writes = changes.filter(c => c.operation !== 'unchanged')
  const dreams = data.dreams.filter(within)
  const reviewed = new Map(data.dreams.flatMap(d => d.reviews.map(r => [r.noteId, { review: r, dream: d }] as const)))
  const notes = [...data.notes.values()].filter(n => within({ at: n.settledAt ?? n.at }))
  const feedback = data.feedback.filter(within)
  const { summary, targets } = value.report(data.changes, from, asOf, signal)
  const report = {
    period, from: new Date(from).toISOString(), asOf: new Date(asOf).toISOString(),
    semantics: 'Currently visible retained evidence only [from,asOf). Markers by creation, attempts by end (unresolved by start), Notes by settlement with current disposition, batches by creation with current status, writes by occurrence. Not a full history or eligibility denominator. Windows overlap.',
    reflection: { markers: counts(data.markers.filter(within).map(m => m.status)), attempts: attempts.length,
      outcomes: counts(attempts.map(a => a.outcome)), triggers: counts(attempts.map(a => a.trigger)),
      reasons: counts(attempts.flatMap(a => a.reason ? [a.reason] : [])), metered: attempts.filter(a => a.inputTokens != null).length,
      inputTokens: attempts.some(a => a.inputTokens != null) ? attempts.reduce((n, a) => n + (a.inputTokens ?? 0), 0) : null,
      notes: notes.length, recoveredNotes: notes.filter(n => n.recovered).length,
      disposition: counts(notes.map(n => reviewed.get(n.noteId!)?.review.status ?? 'unlinked')),
      acknowledgedNotes: notes.filter(n => reviewed.get(n.noteId!)?.dream.acknowledged).length },
    dreams: { batches: dreams.length, acknowledged: dreams.filter(d => d.acknowledged).length,
      outcomes: counts(dreams.map(d => d.status)), unresolvedWithEffects: dreams.filter(d => !d.acknowledged && d.artifacts.length).length },
    changes: { receipts: changes.length, byOperation: counts(changes.map(c => c.operation)),
      writesBySource: counts(writes.map(c => c.source)), decisionEvaluations: counts(changes.flatMap(c => c.evaluation ? [c.evaluation] : [])),
      distinctPaths: new Set(writes.map(c => c.path)).size },
    backlogNow: { pending: data.markers.filter(m => m.status === 'pending').length, parked: data.markers.filter(m => m.status === 'parked').length,
      notesWithoutVisibleBatch: [...data.notes.keys()].filter(id => !reviewed.has(id)).length,
      dreamsNotAcknowledged: data.dreams.filter(d => !d.acknowledged).length,
      unconfirmedWrites: data.dreams.filter(d => d.unconfirmedWrite).length },
    coverage: { reflectionTruncated: data.truncated, activeEvictionsAllTime: data.activeEvicted, activeStorageFailuresSinceStart: data.activeStorageFailures, droppedChangesInVisibleBatches: data.dreams.reduce((n, d) => n + d.changesDropped, 0),
      missing: 'No backfill of unlinked attempts, legacy log batches, removed or inaccessible sources. Active history capped; missing does not mean no learning.' },
    value: summary,
    explicitFeedback: { changes: feedback.length, ratings: counts(feedback.map(row => row.rating)),
      semantics: 'Latest retained owner label per change, by label time. Self-report only; not inferred from reads. No rating is unknown.' },
  }
  return { report, targets }
}
