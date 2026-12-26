import type { LearningProfileWindow } from '../../cron/profile.ts'
import type { LearningSignals } from '../../sessions/learning-signals.ts'
import { matureCohort, recallPath, reflectionProfile } from './reflection-profile.ts'
import type { EncapsulationProfile } from '../../cron/profile-contract.ts'
import type { LearningBatch } from './ledger.ts'

const DAY = 86_400_000

/** Query only. Keep journal paths, revisions, input IDs and attempt IDs inside the join. */
export function encapsulationProfile(batches: readonly LearningBatch[], window: LearningProfileWindow,
  complete: boolean, signals: LearningSignals, catalog: ReadonlySet<string>): EncapsulationProfile {
  const knowledge = reflectionProfile(batches, window, signals, complete, 'encapsulator')
  let contextNotes = 0
  const skillNames = new Set<string>()
  const inputByOrigin = { reflectorLog: 0, retainedLog: 0, wikiSnapshot: 0, wikiRevision: 0, unknown: 0 }
  const reflected = new Set<string>(), wiki = new Map<string, string>()
  const revisions = new Map<string, Set<string>>()
  let skillReceipts = 0, unanchoredSkillReceipts = 0, repeatedRevisions = 0

  const week = matureCohort(window, 7, 'skill', signals, complete), month = matureCohort(window, 30, 'skill', signals, complete)
  for (const batch of batches) {
    if (batch.excluded) continue
    if (batch.pipeline === 'reflector' && batch.state === 'done') {
      for (const event of batch.events) reflected.add(event.id)
    }
    if (batch.pipeline !== 'encapsulator') continue
    const touched = batch.attempts.some(id => window.selected.has(id))
    for (const log of batch.inputEvents) {
      if (log.who === 'context-reflection' && log.path === `.learning/notes/${log.id}.md`) {
        if (touched) contextNotes++
      } else if (reflected.has(log.id)) {
        if (touched) inputByOrigin.reflectorLog++
      } else if (log.who === 'knowledge-discovery' && log.origin === `v:${log.path}`
        && /^memory\/(topics|concepts|tools|decisions)\/[^/]+\.md$/.test(log.path)) {
        const prior = wiki.get(log.path)
        if (touched) inputByOrigin[prior && prior !== log.id ? 'wikiRevision' : 'wikiSnapshot']++
        wiki.set(log.path, log.id)
      } else if (touched) inputByOrigin[/^memory\/events\/[^/]+\.jsonl$/.test(log.path) ? 'retainedLog' : 'unknown']++
    }
    const attempt = batch.attempts.at(-1)
    const anchor = batch.state === 'done' && attempt ? window.lastActivity.get(attempt) : undefined
    for (const artifact of batch.artifacts) {
      if (artifact.kind !== 'skill') continue
      const name = /^skills\/([^/]+)\/SKILL\.md$/.exec(artifact.path)?.[1]
      if (name && anchor !== undefined) {
        const day = Math.floor(anchor / DAY)
        week.include(name, day); month.include(name, day)
      }
      if (!touched) continue
      if (name) skillNames.add(name)
      skillReceipts++
      if (!name || anchor === undefined) unanchoredSkillReceipts++
      const seen = revisions.get(artifact.path) ?? new Set<string>()
      if (seen.has(artifact.revision)) repeatedRevisions++
      seen.add(artifact.revision)
      revisions.set(artifact.path, seen)
    }
  }
  const skillPath = {
    ...recallPath(window, signals, skillNames, 'skill', complete),
    inPublicCatalogNow: [...skillNames].filter(name => catalog.has(name)).length,
  }
  return { inputByOrigin, contextNotes, knowledge, memoryReceipts: knowledge.memoryReceipts, skillPath, skillReceipts, uniqueSkillTargets: revisions.size, unanchoredSkillReceipts,
    revisedTargets: [...revisions.values()].filter(set => set.size > 1).length, repeatedRevisions,
    recalledWithin7d: week.summary(), recalledWithin30d: month.summary(), indexCoverage: complete ? 'complete' : 'partial',
    evidence: 'Inputs and revisions: touched batches, last artifact per path per batch, not creations. Separate mature cohorts: earliest acknowledged target per cohort by final completed attempt last activity (proxy, not publication); next 7/30 full UTC days. Observed ordinary-conversation Skill body reads by name only, excluding automation, learning and unknown origins. Missing evidence is not non-use; no version, distinct conversation, causal or success attribution.' }
}
