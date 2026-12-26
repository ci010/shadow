import { checkpoint, attestedDispositions, prepareCheckpoint, remaining } from './encapsulation.ts'
import { MaintenanceGate } from './maintenance-gate.ts'
import { encapsulationProfile } from './encapsulation-profile.ts'
import type { LearningProfileWindow } from '../../cron/profile.ts'
import { reflectionProfile } from './reflection-profile.ts'
import type { LearningSignals, MemoryWrite } from '../../sessions/learning-signals.ts'
import { mediaReview } from './media-gaps.ts'
import { pendingCandidates, candidateResolutions } from './pending.ts'
import { correctionRequest, correctionRecovery, type CorrectionRequest } from './recovery.ts'
import { validateLogSummary } from '../log-summary.ts'
import { projectStoragePath } from '../../utils/data-paths.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { Journal } from '../../watermarks/journal.ts'
import { ConsumptionCore } from '../../watermarks/core.ts'
import type { LearningOutcome } from '../../cron/contracts.ts'

export const pipelines = ['reflector', 'encapsulator', 'soulReflector'] as const
export type Pipeline = typeof pipelines[number]
const text = z.string().trim().min(1).max(8000)
export const outcomeSchema = z.object({
  status: z.enum(['applied', 'no_change', 'partial', 'blocked', 'draft_only']),
  summary: text, artifacts: z.number().int().nonnegative(), events: z.number().int().nonnegative(),
  evaluated: z.number().int().nonnegative(),
}).strict()
const sourceSchema = z.object({
  sessionId: text, physicalId: text, segmentIndex: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(), end: z.number().int().nonnegative(),
}).strict().refine(value => value.end > value.offset)
export type LearningSource = z.infer<typeof sourceSchema>
const logSchema = z.object({
  id: text, path: text, origin: text, when: text, who: text, what: text,
  summary: z.string().transform(value => validateLogSummary(value)!).optional(),
  why: z.string().optional(), challenge: z.string().optional(), refs: z.array(z.string()).optional(),
}).strict()
export type LearningLog = z.infer<typeof logSchema>

// A source label is never a file capability. Only the Project's host callback
// supplies this inventory, including when validating a journal after restart.
const dreamNote = logSchema.pick({ id: true, path: true, origin: true, what: true, when: true }).extend({
  id: z.string().regex(/^[0-9a-f]{64}$/), who: z.literal('context-reflection'),
  refs: z.array(z.string().regex(/^v:sessions\/[a-zA-Z0-9_-]+\/full$/)).min(1),
}).strict().refine(log => log.path === `.learning/notes/${log.id}.md`)
export function dreamInventory(notes: LearningLog[]) {
  const inventory = new Map<string, LearningLog>()
  for (const raw of notes) {
    const note = dreamNote.parse(raw)
    if (inventory.has(note.id) && !isDeepStrictEqual(inventory.get(note.id), note)) throw new Error('Conflicting Dreaming Note revisions')
    inventory.set(note.id, note)
  }
  return inventory
}
export function hasDreamNotes(batch: LearningBatch): boolean {
  return batch.pipeline === 'encapsulator' && batch.inputEvents.some(log => log.who === 'context-reflection' || log.path.startsWith('.learning/notes/'))
}
const artifactSchema = z.object({
  path: text, revision: text, kind: z.enum(['memory', 'skill', 'soul']),
}).strict()
export const artifactReconciliations = z.array(z.object({
  path: z.string().regex(/^memory\/(?:topics|concepts|identities|tools)\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/),
  priorRevision: z.string().regex(/^[a-f0-9]{64}$/),
  currentRevision: z.string().regex(/^[a-f0-9]{64}$/),
  outcome: z.enum(['retained', 'superseded']), reason: z.string().trim().min(1).max(1200),
}).strict()).max(4)
export type LearningArtifact = z.infer<typeof artifactSchema>
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const noteReason = z.string().trim().min(1).max(280)
export const notUsedNotes = z.array(z.object({ noteId: digest, reason: noteReason }).strict()).max(8)
const noteReview = z.object({ noteId: digest, status: z.enum(['unknown', 'cited', 'not_used']),
  reason: noteReason.optional(), sessionId: text.optional() }).strict()
const changeLimit = 64
const dreamChange = z.object({
  at: z.number().int().nonnegative(), sessionId: text, path: text, previousRevision: z.union([digest, z.literal('')]), revision: digest,
  action: z.enum(['save', 'patch', 'save_wiki']), operation: z.enum(['created', 'updated', 'unchanged']),
  evaluation: z.enum(['new', 'supported', 'corrected', 'retired']).optional(),
  evidence: z.array(digest).min(1).max(16), diff: z.string().max(4096).optional(), bodyRevision: digest.optional(),
}).strict()
type DreamWrite = Pick<z.infer<typeof dreamChange>, 'sessionId' | 'previousRevision' | 'evidence' | 'action' | 'diff' | 'bodyRevision' | 'evaluation'>

// Explicit non-use is a receipt claim; citations come only from read-back effects.
// Neither consumption nor the presence of a historical artifact establishes either.
function reviews(batch: LearningBatch, unused: z.infer<typeof notUsedNotes> = []): z.infer<typeof noteReview>[] {
  const byId = new Map(batch.noteReviews?.map(review => [review.noteId, review]))
  const seen = new Set<string>()
  for (const { noteId, reason } of unused) {
    if (seen.has(noteId) || !batch.inputEvents.some(log => log.id === noteId) || byId.get(noteId)?.status === 'cited') {
      throw new Error('notUsed requires unique assigned Note IDs not cited in any saved effect.')
    }
    seen.add(noteId)
    byId.set(noteId, { noteId, reason, status: 'not_used', sessionId: batch.attempts.at(-1) })
  }
  return batch.inputEvents.map(({ id }) => byId.get(id) ?? { noteId: id, status: 'unknown' })
}
// Compatibility boundary: events/inputEvents and outcome.events are persisted
// journal/API keys for memory logs. Keep their spelling to preserve old retries,
// consumption IDs and JSONL/SQLite-backed session receipts without migration.
const batchSchema = z.object({
  id: z.string().uuid(), createdAt: z.string().datetime(), pipeline: z.enum(pipelines), sources: z.array(sourceSchema),
  inputEvents: z.array(logSchema), events: z.array(logSchema), artifacts: z.array(artifactSchema),
  attempts: z.array(z.string()), state: z.enum(['pending', 'running', 'done']),
  changes: z.array(dreamChange).max(changeLimit).optional(), changesDropped: z.number().int().nonnegative().optional(),
  noteReviews: z.array(noteReview).optional(),
  unconfirmedWrite: z.object({ code: z.literal('dream_unconfirmed_write'), sessionId: text, path: text }).strict().optional(),
  mediaReview: mediaReview.optional(),
  // Streaks can break on writes or interruption; the review obligation cannot.
  mediaReviewRequired: z.literal(true).optional(),
  pendingCandidates: pendingCandidates.optional(),
  // One durable continuation per batch, not per candidate/path/rewording.
  candidateContinuationUsed: z.boolean().optional(),
  candidateResolutions: candidateResolutions.optional(),
  artifactReconciliations: artifactReconciliations.optional(),
  correctionRecovery: correctionRecovery.optional(),
  encapsulationPending: checkpoint.optional(),
  encapsulationDispositions: attestedDispositions.optional(),
  excluded: z.string().optional(),
  retry: z.object({ attempts: z.number().int().nonnegative(), notBefore: z.number().nonnegative(), paused: z.string().optional() }).optional(),
  proposal: outcomeSchema.optional(), evaluated: z.array(z.string()), error: z.string().optional(),
}).strict()
export type LearningBatch = z.infer<typeof batchSchema>
export const retrySchema = z.object({
  attempts: z.number().int().nonnegative(), notBefore: z.number().nonnegative().optional(),
  paused: z.string().optional(), lastError: z.string().optional(),
}).strict()
export type LearningRetry = z.infer<typeof retrySchema>
const stateSchema = z.object({
  version: z.literal(1), projectId: text,
  cursors: z.record(z.string(), z.number().int().nonnegative()),
  legacy: z.record(z.string(), z.object({ segmentIndex: z.number().int().nonnegative(), messageCount: z.number().int().nonnegative() })),
  batches: z.array(batchSchema), outcomes: z.record(z.string(), outcomeSchema),
  consumed: z.object({ encapsulator: z.array(z.string()), soulReflector: z.array(z.string()) }),
  retries: z.record(z.string(), retrySchema),
  preferFresh: z.record(z.string(), z.boolean()).optional(),
}).strict()
export const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex')

/** Project-owned journal, independent of the JSONL/SQLite session-store choice. */
export class LearningLedger {
  private state: z.infer<typeof stateSchema>
  private committed: z.infer<typeof stateSchema>
  private readonly file: string
  private readonly journal: Journal<z.infer<typeof stateSchema>>
  constructor(readonly workspace: string, readonly projectId: string) {
    this.file = projectStoragePath(workspace, '.learning', 'state.v1.json')
    this.journal = new Journal(this.file, value => stateSchema.parse(value))
    if (existsSync(this.file)) {
      this.state = this.journal.read(undefined as never)
      if (this.state.projectId !== projectId) throw new Error('Learning journal belongs to a different Project')
    } else {
      const legacyFile = projectStoragePath(workspace, 'memory', '.reflect-watermark.json')
      const legacy = existsSync(legacyFile) ? z.object({
        lastRunAt: z.string(), sessions: stateSchema.shape.legacy,
      }).parse(JSON.parse(readFileSync(legacyFile, 'utf8'))).sessions : {}
      this.state = { version: 1, projectId, cursors: {}, legacy, batches: [], outcomes: {},
        consumed: { encapsulator: [], soulReflector: [] }, retries: {} }
    }
    this.committed = structuredClone(this.state)
  }
  private save(): void {
    try {
      stateSchema.parse(this.state)
      new MaintenanceGate(this.workspace).writeSync([], () => {
        this.journal.save(this.state)
        // Publication succeeded even if admission cleanup subsequently fails.
        this.committed = structuredClone(this.state)
      })
    } catch (error) {
      this.state = structuredClone(this.committed)
      throw error
    }
  }
  private sourceCursor(source: Omit<LearningSource, 'offset' | 'end'>): number {
    const known = this.state.cursors[source.physicalId]
    if (known !== undefined) return known
    const legacy = this.state.legacy[source.sessionId]
    if (!legacy || source.segmentIndex > legacy.segmentIndex) return 0
    return source.segmentIndex < legacy.segmentIndex ? Number.MAX_SAFE_INTEGER : legacy.messageCount
  }
  private core(knownSource?: Omit<LearningSource, 'offset' | 'end'>) {
    return new ConsumptionCore<number, LearningBatch>({
      batches: () => this.state.batches,
      cursor: (key, batch) => {
        const source = knownSource?.physicalId === key ? knownSource : batch?.sources.find(s => s.physicalId === key)
        return source ? this.sourceCursor(source) : (this.state.cursors[key] ?? 0)
      },
      advance: (key, value) => { this.state.cursors[key] = value },
      consumer: batch => batch.pipeline,
      ranges: batch => batch.sources.map(s => ({ source: s.physicalId, from: s.offset, to: s.end })),
    })
  }
  cursor(source: Omit<LearningSource, 'offset' | 'end'>): number {
    return this.core(source).cursor(source.physicalId)
  }
  private canContinueCandidates(batch: LearningBatch): boolean {
    return batch.pipeline === 'reflector' && batch.retry?.attempts === 3
      && !batch.candidateContinuationUsed && !!batch.pendingCandidates?.length
  }
  queueCorrection(raw: CorrectionRequest): void {
    const request = correctionRequest.parse(raw)
    new MaintenanceGate(this.workspace).assertReadable(`skills/${request.target}/SKILL.md`)
    const batch = this.required(request.batchId)
    if (batch.pipeline !== 'encapsulator' || batch.state !== 'pending' || batch.excluded
      || (batch.retry?.attempts ?? 0) < 3) throw new Error('Correction recovery requires a parked encapsulator batch with three deferrals')
    if (this.state.batches.some(b => b.pipeline === 'encapsulator' && b.state === 'running')) throw new Error('Encapsulator is running; queue after it settles')
    if (batch.correctionRecovery) throw new Error('Correction recovery already queued or spent; retained for review')
    const allowed = new Set(batch.inputEvents.flatMap(log => log.refs ?? []))
    if (request.evidence.some(ref => !allowed.has(ref))) throw new Error('Correction evidence must be an exact original assigned reference')
    const originalFailure = [batch.error, batch.proposal?.summary].filter(Boolean).join('\n')
    if (!originalFailure) throw new Error('Correction recovery requires retained original failure evidence')
    batch.correctionRecovery = { ...request, originalFailure, admitted: false,
      priorArtifactRevision: batch.artifacts.find(a => a.path === `skills/${request.target}/SKILL.md`)?.revision }
    this.save()
  }
  parkCorrection(id: string, reason: string): void {
    const batch = this.required(id)
    if (!batch.correctionRecovery) throw new Error('No correction recovery request')
    batch.correctionRecovery.closedReason = reason
    batch.error = reason
    this.save()
  }
  private correctionDue(batch: LearningBatch): boolean {
    return batch.pipeline === 'encapsulator' && !!batch.correctionRecovery && !batch.correctionRecovery.admitted && !batch.correctionRecovery.closedReason
  }
  private exhausted(batch: LearningBatch): boolean {
    // Count admissions too: abort, crash or lost defer must not renew a run.
    return (batch.retry?.attempts ?? 0) >= 3 || batch.pipeline === 'encapsulator' && batch.attempts.length >= 3
  }
  private mediaParked(batch: LearningBatch): boolean {
    return batch.pipeline === 'reflector' && batch.state === 'pending' && !batch.pendingCandidates?.length
      && !!batch.mediaReview?.repeated && (batch.proposal?.status === 'partial' || batch.proposal?.status === 'blocked')
  }
  private parked(batch: LearningBatch): boolean {
    return batch.state === 'pending' && (this.mediaParked(batch) || this.exhausted(batch)) && !this.canContinueCandidates(batch) && !this.correctionDue(batch)
  }
  /** Rotate fresh selection after the last reservation, independently of acknowledgement. */
  lastReflectionSource(): string | undefined {
    return this.state.batches.findLast(batch => batch.pipeline === 'reflector' && !batch.excluded && batch.sources.length)?.sources[0].sessionId
  }
  private confirmedReflectorBatch(batch: LearningBatch): boolean {
    if (batch.pipeline !== 'reflector' || batch.excluded || batch.state !== 'done') return false
    const attempt = batch.attempts.at(-1)
    const receipt = attempt && this.state.outcomes[attempt]
    return !!receipt && (receipt.status === 'applied' || receipt.status === 'no_change')
  }
  /** Only attest the exact historical record, never current truth or read permission. */
  confirmedReflection(log: LearningLog): boolean {
    return this.state.batches.some(batch => this.confirmedReflectorBatch(batch)
      && batch.sources.some(source => source.sessionId === log.origin)
      && batch.events.some(event => event.id === log.id && isDeepStrictEqual(event, log)))
  }
  private consumedNotes?: readonly string[]
  /** Immutable exclusion list for the host inventory. Legacy log IDs are not Notes. */
  consumedDreamNoteIds(): readonly string[] {
    if (!this.consumedNotes) {
      const consumed = new Set(this.state.consumed.encapsulator)
      const ids = new Set<string>()
      for (const batch of this.state.batches) {
        if (batch.state !== 'done' || batch.excluded || !hasDreamNotes(batch)) continue
        for (const note of batch.inputEvents) if (consumed.has(note.id)) ids.add(note.id)
      }
      this.consumedNotes = Object.freeze([...ids])
    }
    return this.consumedNotes
  }
  /** Migration visibility only. No new reservation, discovery stats, or history scan. */
  legacyUnconsumedCount(): number {
    const unavailable = this.unavailableIds('encapsulator')
    let count = 0
    for (const batch of this.state.batches) {
      if (!this.confirmedReflectorBatch(batch)) continue
      const origins = new Set(batch.sources.map(source => source.sessionId))
      for (const log of batch.events) {
        if (!origins.has(log.origin) || unavailable.has(log.id)) continue
        unavailable.add(log.id)
        count++
      }
    }
    return count
  }
  private lastDiscovery?: { at: string; eligible: number; offered: number }
  // Optional instrumentation, separate from the strict v1 learning journal.
  signals?: LearningSignals
  profileReflection(window: LearningProfileWindow, complete: boolean) {
    if (this.signals) return reflectionProfile(this.state.batches, window, this.signals, complete)
  }
  profileEncapsulation(window: LearningProfileWindow, complete: boolean, catalog: ReadonlySet<string>) {
    if (this.signals) return { ...encapsulationProfile(this.state.batches, window, complete, this.signals, catalog), lastDiscovery: this.lastDiscovery }
  }
  profileBatches(pipeline: Pipeline) {
    return this.state.batches.filter(batch => batch.pipeline === pipeline && !batch.excluded).map(batch => ({
      createdAt: batch.createdAt, attempts: [...batch.attempts], state: batch.state, parked: this.parked(batch),
      ...(this.mediaParked(batch) ? { mediaParked: true } : {}),
      artifacts: batch.artifacts.length, events: batch.events.length, evaluated: batch.evaluated.length,
    }))
  }
  pending(pipeline: Pipeline, dueOnly = false, predicate: (batch: LearningBatch) => boolean = () => true): LearningBatch | undefined {
    return structuredClone(this.state.batches.filter(batch => batch.pipeline === pipeline && batch.state !== 'done' && !batch.excluded && predicate(batch)
      && (!dueOnly || batch.state === 'running' || (!this.parked(batch) && (batch.retry?.notBefore ?? 0) <= Date.now())))
      .sort((a, b) => Number(this.correctionDue(b)) - Number(this.correctionDue(a)) || (a.retry?.notBefore ?? 0) - (b.retry?.notBefore ?? 0))[0])
  }
  /** First uncovered interval. Excluding a mixed batch can reopen a gap before
   * later reservations, including ones already verified out of order. */
  selectionWindow(source: Omit<LearningSource, 'offset' | 'end'>, includePending = true) {
    let offset = this.cursor(source)
    const ranges: LearningSource[] = []
    for (const batch of this.state.batches) {
      if (batch.excluded || !includePending && batch.state !== 'done') continue
      for (const range of batch.sources) {
        if (range.physicalId === source.physicalId && range.end > offset) ranges.push(range)
      }
    }
    for (const range of ranges.sort((a, b) => a.offset - b.offset)) {
      if (range.offset > offset) return { offset, limit: range.offset }
      offset = Math.max(offset, range.end)
    }
    return { offset, limit: Number.MAX_SAFE_INTEGER }
  }
  selectionCursor(source: Omit<LearningSource, 'offset' | 'end'>): number {
    return this.selectionWindow(source).offset
  }
  defer(id: string, retryable: boolean): void {
    const batch = this.required(id)
    const attempts = (batch.retry?.attempts ?? 0) + 1
    batch.retry = { attempts, notBefore: Date.now() + (retryable
      ? Math.min(3_600_000, 60_000 * 2 ** Math.min(attempts - 1, 6)) : 3_600_000) }
    if (this.parked(batch)) {
      batch.retry.paused = this.mediaParked(batch) ? 'Repeated missing image evidence; retained for manual /learn review.'
        : 'Automatic retry limit reached; evidence and effects retained. Manual /learn may retry.'
    }
    this.save()
  }
  batch(id: string): LearningBatch { return structuredClone(this.required(id)) }
  select(pipeline: Pipeline, sources: LearningSource[], logs: LearningLog[], manual = false, predicate: (batch: LearningBatch) => boolean = () => true): LearningBatch | undefined {
    const due = this.pending(pipeline, !manual, predicate)
    const fresh = sources.length > 0 || logs.length > 0
    const batch = fresh && (!due || !this.correctionDue(due) && this.state.preferFresh?.[pipeline]) ? this.create(pipeline, sources, logs) : due
    if (batch) {
      this.state.preferFresh ??= {}
      this.state.preferFresh[pipeline] = batch === due
      this.save()
    }
    return batch
  }
  batchFor(sessionId: string): LearningBatch | undefined {
    return structuredClone(this.state.batches.find(batch => batch.attempts.at(-1) === sessionId && batch.state === 'running'))
  }
  unfinished(): LearningBatch[] { return structuredClone(this.state.batches.filter(batch => batch.state !== 'done' && !batch.excluded)) }
  /** Detached history, not proof of current authorization, persistence or usefulness. */
  auditDreams(lightweight = false, visible?: ReadonlySet<string>): LearningBatch[] {
    return structuredClone(this.state.batches.filter(batch => batch.excluded === undefined && hasDreamNotes(batch)
      && batch.inputEvents.every(log => (!visible || visible.has(log.id)) && dreamNote.safeParse(log).success))
      .map(batch => ({ ...batch, noteReviews: reviews(batch), ...(lightweight ? {
        inputEvents: batch.inputEvents.map(log => ({ ...log, what: '' })),
        changes: batch.changes?.map(({ diff: _diff, ...rest }) => rest),
      } : {}) })))
  }
  /** Detached persisted receipts for the trusted maintenance adapter. Not a write or
   * client provenance API; consumers must independently verify current source bytes. */
  maintenanceArtifacts(): { batchId: string; artifact: LearningArtifact }[] {
    return structuredClone(this.state.batches.flatMap(batch => batch.artifacts.map(artifact => ({ batchId: batch.id, artifact }))))
  }
  outcome(sessionId: string): LearningOutcome | undefined { return structuredClone(this.state.outcomes[sessionId]) }
  retry(pipeline: Pipeline): LearningRetry { return structuredClone(this.state.retries[pipeline] ?? { attempts: 0 }) }
  setRetry(pipeline: Pipeline, retry: LearningRetry): void { this.state.retries[pipeline] = retrySchema.parse(retry); this.save() }
  private retiredDocumentReference(log: LearningLog): boolean {
    const gate = new MaintenanceGate(this.workspace)
    return [log.path, log.origin, ...(log.refs ?? [])].some(reference => {
      let path = reference.replace(/^v:/, '')
      if (path.startsWith('knowledge/entry/')) {
        try { path = decodeURIComponent(path.slice('knowledge/entry/'.length)) } catch { return false }
      }
      path = path.split(/[?#]/)[0]!
      return /^(memory|skills)\//.test(path) && gate.isHidden(path)
    })
  }
  logsFor(pipeline: 'encapsulator' | 'soulReflector', retained: LearningLog[] = []): LearningLog[] {
    return this.availableLogs(pipeline, retained, false)
  }
  dreamInputs(notes: ReadonlyMap<string, LearningLog>): LearningLog[] {
    return this.availableLogs('encapsulator', [...notes.values()], true)
  }
  private unavailableIds(pipeline: 'encapsulator' | 'soulReflector') {
    return new Set([...this.state.consumed[pipeline], ...this.state.batches
      .filter(batch => batch.pipeline === pipeline && batch.state !== 'done' && !batch.excluded).flatMap(batch => batch.inputEvents.map(log => log.id))])
  }
  private availableLogs(pipeline: 'encapsulator' | 'soulReflector', retained: LearningLog[], dreaming: boolean): LearningLog[] {
    const candidates: LearningLog[] = dreaming ? retained : []
    if (!dreaming) {
      const known = retained.length ? new Set<string>() : undefined
      for (const batch of this.state.batches) {
        if (known) for (const event of batch.events) known.add(event.id)
        if (batch.pipeline === 'reflector' && batch.state === 'done') candidates.push(...batch.events)
      }
      for (const log of retained) if (!known?.has(log.id)) candidates.push(log)
    }
    const seen = this.unavailableIds(pipeline)
    const eligible = candidates.filter(log => {
      if (!dreaming && (log.who === 'context-reflection' || log.path.startsWith('.learning/notes/'))) return false
      if (seen.has(log.id) || this.retiredDocumentReference(log)) return false
      seen.add(log.id)
      return true
    })
    const offered = eligible.slice(0, pipeline === 'encapsulator' ? 8 : 40)
    // This is the latest pre-selection inventory, not proof of a new batch:
    // selection can still prefer a pending retry. Never rescan Wiki for stats.
    if (pipeline === 'encapsulator') this.lastDiscovery = { at: new Date().toISOString(), eligible: eligible.length, offered: offered.length }
    return structuredClone(offered)
  }
  create(pipeline: Pipeline, sources: LearningSource[], inputEvents: LearningLog[]): LearningBatch {
    if (inputEvents.some(log => this.retiredDocumentReference(log))) throw new Error('Retired document references cannot enter a new learning batch')
    const batch = batchSchema.parse({ id: randomUUID(), createdAt: new Date().toISOString(), pipeline, sources, inputEvents,
      events: [], artifacts: [], evaluated: [], attempts: [], state: 'pending' })
    const assigned = new Set<string>()
    for (const source of batch.sources) {
      const { offset, limit } = this.selectionWindow(source)
      if (source.offset !== offset || source.end > limit || assigned.has(source.physicalId)) throw new Error('Learning reservation conflict')
      assigned.add(source.physicalId)
    }
    if (this.state.batches.some(other => other.pipeline === pipeline && other.state === 'running')) throw new Error('Learning pipeline is running')
    this.state.batches.push(batch); this.save()
    return structuredClone(batch)
  }
  bind(id: string, sessionId: string): void {
    const batch = this.required(id)
    if (batch.excluded) throw new Error('Learning batch is excluded')
    if (batch.correctionRecovery?.admitted || batch.correctionRecovery?.closedReason) throw new Error('Correction recovery admission already spent; review required')
    this.core().claim(id, sessionId); delete batch.proposal; delete batch.encapsulationDispositions
    if (batch.correctionRecovery) batch.correctionRecovery.admitted = true
    // Spend at admission, including manual admission, so interruption/restart cannot
    // renew the extra opportunity. Selection alone (before dispatch) spends nothing.
    if (this.canContinueCandidates(batch)) batch.candidateContinuationUsed = true
    this.save()
  }
  private required(id: string): LearningBatch {
    return this.core().required(id)
  }
  /** Pin the first missing receipt across interruptions. File history identifies
   * a target, not an authorized revision or the Notes used by the old write. */
  flagUnconfirmedWrite(id: string, sessionId: string, path: string): string {
    const batch = this.required(id)
    if (!hasDreamNotes(batch) || !batch.attempts.includes(sessionId)) throw new Error('Unknown Dreaming attempt')
    if (!batch.unconfirmedWrite) {
      batch.unconfirmedWrite = { code: 'dream_unconfirmed_write', sessionId, path }
      batch.error = `dream_unconfirmed_write: ${path} (${sessionId}); review /learn recover-status ${id} before retrying /learn dreaming. Do not overwrite or claim historical bytes.`
      this.save()
    }
    return batch.error!
  }
  private recordDreamWrite(batch: LearningBatch, artifact: LearningArtifact, operation?: MemoryWrite, write?: DreamWrite): void {
    if (!write || batch.state !== 'running' || batch.attempts.at(-1) !== write.sessionId || batch.proposal
      || write.evidence.some(id => !batch.inputEvents.some(log => log.id === id))) {
      throw new Error('Dreaming effects require assigned Note evidence in the active attempt.')
    }
    const evidence = [...new Set(write.evidence)]
    const change = dreamChange.parse({ ...write, evidence, operation, at: Date.now(), path: artifact.path, revision: artifact.revision })
    const history = batch.changes ??= []
    if (batch.unconfirmedWrite?.path === change.path) {
      delete batch.unconfirmedWrite
      if (batch.error?.startsWith('dream_unconfirmed_write:')) delete batch.error
    }
    history.push(change)
    if (history.length > changeLimit) {
      history.shift()
      batch.changesDropped = (batch.changesDropped ?? 0) + 1
    }
    if (history.length > 12) delete history[history.length - 13].diff
    batch.noteReviews = reviews(batch).map(review => evidence.includes(review.noteId)
      ? { noteId: review.noteId, status: 'cited', sessionId: change.sessionId } : review)
  }
  artifact(id: string, artifact: LearningArtifact, evaluation?: string, operation?: MemoryWrite, write?: DreamWrite): void {
    const batch = this.required(id)
    const parsed = artifactSchema.parse(artifact)
    if (hasDreamNotes(batch)) {
      if (operation === 'unchanged' || write?.previousRevision === parsed.revision) return
      this.recordDreamWrite(batch, parsed, operation, write)
    }
    batch.artifacts = [...batch.artifacts.filter(item => item.path !== artifact.path), parsed]
    // Even a replacement at an existing path breaks a no-progress streak.
    delete batch.mediaReview
    if (evaluation && !batch.evaluated.includes(evaluation)) batch.evaluated.push(evaluation)
    this.save()
    if (operation && (batch.pipeline === 'reflector' || hasDreamNotes(batch)) && artifact.kind === 'memory') {
      this.signals?.write(id, artifact.path, artifact.revision, operation)
    }
  }
  log(id: string, log: LearningLog): void {
    const batch = this.required(id)
    if (!batch.events.some(item => item.id === log.id)) {
      batch.events.push(logSchema.parse(log))
      delete batch.mediaReview
    }
    this.save()
  }
  propose(id: string, status: LearningOutcome['status'], summary: string, candidates?: z.infer<typeof pendingCandidates>, resolutions?: z.infer<typeof candidateResolutions>, reconciliations?: z.infer<typeof artifactReconciliations>,
    work?: { notUsed?: z.infer<typeof notUsedNotes>; remaining?: z.infer<typeof remaining>; dispositions?: z.infer<typeof attestedDispositions>;
      verifiedMedia?: z.infer<typeof mediaReview>['items']; mediaRechecked?: boolean; overviewReviewed?: boolean }): void {
    const batch = this.required(id)
    const success = status === 'applied' || status === 'no_change'
    if (success && batch.unconfirmedWrite) throw new Error(batch.error ?? batch.unconfirmedWrite.code)
    if (success && batch.mediaReviewRequired && !work?.overviewReviewed) {
      throw new Error('Media recovery requires complete overview reads of all assigned physical ranges in this attempt. Otherwise report partial/blocked.')
    }
    const pending = prepareCheckpoint(batch, success, work?.remaining, work?.dispositions)
    if (work?.notUsed && !hasDreamNotes(batch)) throw new Error('notUsed is only for Dreaming Notes.')
    if (hasDreamNotes(batch)) batch.noteReviews = reviews(batch, notUsedNotes.optional().parse(work?.notUsed))
    // A proposed success can still fail audit or be interrupted. Retain its
    // pending items until verified completion, including across restart.
    if (!success && pending?.length) batch.encapsulationPending = pending
    if (work?.dispositions?.length) batch.encapsulationDispositions = work.dispositions
    if (reconciliations !== undefined) batch.artifactReconciliations = artifactReconciliations.parse(reconciliations)
    if (resolutions !== undefined) batch.candidateResolutions = candidateResolutions.parse(resolutions)
    if (candidates !== undefined) batch.pendingCandidates = pendingCandidates.parse(candidates)
    const items = work?.verifiedMedia
    if (items && batch.pipeline === 'reflector' && (status === 'partial' || status === 'blocked')
      && !batch.pendingCandidates?.length && !batch.candidateResolutions?.length
      && !batch.artifactReconciliations?.some(r => r.outcome !== 'retained')) {
      batch.mediaReview = mediaReview.parse({ items, repeated: !!work?.mediaRechecked && isDeepStrictEqual(batch.mediaReview?.items, items) })
      batch.mediaReviewRequired = true
    } else delete batch.mediaReview
    batch.proposal = outcomeSchema.parse({ status, summary, artifacts: batch.artifacts.length,
      events: batch.events.length, evaluated: batch.evaluated.length })
    this.save()
  }
  complete(id: string): LearningOutcome {
    const batch = this.required(id)
    const outcome = batch.proposal
    if (!outcome) throw new Error('Learning result was not submitted')
    const sessionId = batch.attempts.at(-1)
    if (!sessionId) throw new Error('Learning batch has no execution')
    const success = outcome.status === 'applied' || outcome.status === 'no_change'
    if (success && batch.unconfirmedWrite) throw new Error(batch.error ?? batch.unconfirmedWrite.code)
    if (success) prepareCheckpoint(batch, true, undefined, batch.encapsulationDispositions)
    this.state.outcomes[sessionId] = outcome
    if (success) {
      delete batch.mediaReviewRequired
      delete batch.encapsulationPending
      if (batch.pipeline !== 'reflector') {
        this.state.consumed[batch.pipeline] = [...new Set([
          ...this.state.consumed[batch.pipeline], ...batch.inputEvents.map(log => log.id),
        ])]
      }
      if (hasDreamNotes(batch)) this.consumedNotes = undefined
      batch.state = 'done'
      // Only verified contiguous ranges acknowledge history; later successes cannot skip a failed hole.
      for (const source of batch.sources) {
        this.state.cursors[source.physicalId] = this.selectionWindow(source, false).offset
      }
    } else this.core().settle(id, sessionId, false)
    this.save()
    return structuredClone(outcome)
  }
  /** Retire a reservation, not a review receipt. Keep all effects, attempts and outcomes.
   * Mixed batches release their eligible ranges for a fresh bounded review too.
   */
  exclude(id: string, reason: string): void {
    const batch = this.required(id)
    if (batch.state === 'done' || batch.excluded) return
    this.core().recover(id)
    batch.excluded = reason
    this.save()
  }
  interrupt(id: string, error: string): void {
    error = error.trim().slice(0, 8000) || 'Learning execution interrupted without a diagnostic.'
    const batch = this.required(id)
    const sessionId = batch.attempts.at(-1)
    if (sessionId) this.state.outcomes[sessionId] = {
      status: batch.artifacts.length || batch.events.length ? 'partial' : 'blocked',
      summary: error, artifacts: batch.artifacts.length, events: batch.events.length, evaluated: batch.evaluated.length,
    }
    this.core().recover(id)
    if (!batch.unconfirmedWrite) batch.error = error
    delete batch.proposal; delete batch.mediaReview
    this.save()
  }
}
