import type { EncapsulationWindow } from '../../cron/profile.ts'
import type { EncapsulationProfile, RecallCohort } from '../../cron/profile-contract.ts'
import type { LearningBatch } from './ledger.ts'

const DAY = 86_400_000
const date = (day: number) => new Date(day * DAY).toISOString().slice(0, 10)

/** Query only. Keep journal paths, revisions, input IDs and attempt IDs inside the join. */
export function encapsulationProfile(batches: readonly LearningBatch[], window: EncapsulationWindow,
  readBetween: (entry: string, fromDay: string, untilDay: string) => boolean, complete: boolean): EncapsulationProfile {
  const inputByOrigin = { reflectorLog: 0, retainedLog: 0, wikiSnapshot: 0, wikiRevision: 0, unknown: 0 }
  const reflected = new Set<string>(), wiki = new Map<string, string>()
  const revisions = new Map<string, Set<string>>()
  let skillReceipts = 0, unanchoredSkillReceipts = 0, repeatedRevisions = 0

  // Shift the anchor cohort back so even a 24h query has fully elapsed follow-up days.
  function cohort(days: number) {
    const until = Math.floor(window.asOf / DAY) - days, from = until - window.days
    const anchors = new Map<string, number>()
    return {
      include(name: string, day: number) {
        if (day >= from && day < until) anchors.set(name, Math.min(day, anchors.get(name) ?? day))
      },
      summary(): RecallCohort {
        let observedTargets = 0
        for (const [name, day] of anchors) {
          if (readBetween(name, date(day + 1), date(day + 1 + days))) observedTargets++
        }
        return { anchorFromDay: date(from), anchorUntilDayExclusive: date(until), eligibleTargets: anchors.size, observedTargets }
      },
    }
  }
  const week = cohort(7), month = cohort(30)
  for (const batch of batches) {
    if (batch.excluded) continue
    if (batch.pipeline === 'reflector' && batch.state === 'done') {
      for (const event of batch.events) reflected.add(event.id)
    }
    if (batch.pipeline !== 'encapsulator') continue
    const touched = batch.attempts.some(id => window.selected.has(id))
    for (const log of batch.inputEvents) {
      if (reflected.has(log.id)) {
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
      skillReceipts++
      if (!name || anchor === undefined) unanchoredSkillReceipts++
      const seen = revisions.get(artifact.path) ?? new Set<string>()
      if (seen.has(artifact.revision)) repeatedRevisions++
      seen.add(artifact.revision)
      revisions.set(artifact.path, seen)
    }
  }
  return { inputByOrigin, skillReceipts, uniqueSkillTargets: revisions.size, unanchoredSkillReceipts,
    revisedTargets: [...revisions.values()].filter(set => set.size > 1).length, repeatedRevisions,
    recalledWithin7d: week.summary(), recalledWithin30d: month.summary(), indexCoverage: complete ? 'complete' : 'partial',
    evidence: 'Inputs and revisions: touched batches, last artifact per path per batch, not creations. Separate mature cohorts: earliest acknowledged target per cohort by final completed attempt last activity (proxy, not publication); next 7/30 full UTC days. Observed ordinary-conversation Skill body reads by name only, excluding automation, learning and unknown origins. Missing evidence is not non-use; no version, distinct conversation, causal or success attribution.' }
}
