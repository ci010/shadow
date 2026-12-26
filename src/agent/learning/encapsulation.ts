import { z } from 'zod'
import type { LearningBatch } from './ledger.ts'

// Hints only. Never authorize a write or extend the original input reservation.
const target = z.string().regex(/^(?:skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/SKILL|memory\/(?:decisions|topics|concepts|tools)\/[a-z0-9]+(?:-[a-z0-9]+)*)\.md$/).max(160)
const note = z.string().trim().min(1).max(500)
const item = z.object({ path: target, inputId: z.string().min(1).max(8000), next: note }).strict()
export const remaining = z.array(item).max(8)
export const checkpoint = z.array(item.extend({ previousRevision: z.string().optional() })).max(8)
const disposition = z.object({ path: target, outcome: z.enum(['published', 'duplicate', 'unsupported', 'superseded']), reason: note }).strict()
export const dispositions = z.array(disposition).max(8)
// Host only: never accept a model-supplied revision as proof of reading.
export const attestedDispositions = z.array(disposition.extend({ readRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() })).max(8)

export function prepareCheckpoint(batch: LearningBatch, success: boolean, additions?: z.infer<typeof remaining>, resolved?: z.infer<typeof attestedDispositions>) {
  if (batch.pipeline !== 'encapsulator') {
    if (additions || resolved) throw new Error('Encapsulation work items require an encapsulator batch.')
    return
  }
  if (!success && resolved?.length) throw new Error('Submit dispositions only with verified success. Partial retains all open items.')
  const pending = new Map(batch.encapsulationPending?.map(entry => [entry.path, entry]))
  const paths = [...(additions ?? []), ...(resolved ?? [])].map(entry => entry.path)
  if (new Set(paths).size !== paths.length) throw new Error('Use one encapsulation item per target path.')
  for (const entry of additions ?? []) {
    if (!batch.inputEvents.some(log => log.id === entry.inputId)) throw new Error('Use an assigned inputId for remaining encapsulation work.')
    if (pending.has(entry.path)) throw new Error('Earlier remaining work is retained automatically. Resolve it explicitly instead of replacing it.')
    pending.set(entry.path, { ...entry, previousRevision: batch.artifacts.find(a => a.path === entry.path)?.revision })
  }
  for (const entry of resolved ?? []) {
    const previous = pending.get(entry.path)
    if (!previous) throw new Error('Unknown encapsulation work item.')
    if (entry.outcome === 'published' && !batch.artifacts.some(a => a.path === entry.path && a.revision !== previous.previousRevision)) {
      throw new Error('Published requires a new same-target artifact after the checkpoint.')
    }
    if (entry.outcome !== 'published' && !entry.readRevision) throw new Error('Disposition requires fresh target read in this attempt.')
    pending.delete(entry.path)
  }
  if (success && pending.size) throw new Error('Unresolved encapsulation work requires partial or explicit dispositions.')
  return checkpoint.parse([...pending.values()])
}

export const remainingParameter = {
  type: 'array', maxItems: 8,
  description: 'Encapsulator partial/blocked/draft_only: new unsaved items by exact path (skills/<slug>/SKILL.md or memory/<decisions|topics|concepts|tools>/<slug>.md), assigned input log ID and next action. Omit prior items; retained automatically.',
  items: { type: 'object', properties: { path: { type: 'string' }, inputId: { type: 'string' }, next: { type: 'string', maxLength: 500 } }, required: ['path', 'inputId', 'next'], additionalProperties: false },
}
export const dispositionsParameter = {
  type: 'array', maxItems: 8,
  description: 'Encapsulator applied/no_change only: resolve every prior remaining path. Published requires a new matching artifact. Otherwise use learned_skill or learning_memory read/read_wiki on that exact nonempty target in this attempt and explain the evidence. Missing or changed targets require partial or fresh review.',
  items: { type: 'object', properties: { path: { type: 'string' }, outcome: { type: 'string', enum: ['published', 'duplicate', 'unsupported', 'superseded'] }, reason: { type: 'string', maxLength: 500 } }, required: ['path', 'outcome', 'reason'], additionalProperties: false },
}
