import type { LearningProfileWindow } from '../../cron/profile.ts'
import type { RecallPathProfile, ReflectionProfile } from '../../cron/profile-contract.ts'
import type { LearningSignals } from '../../sessions/learning-signals.ts'
import type { LearningBatch } from './ledger.ts'

const DAY = 86_400_000
const date = (day: number) => new Date(day * DAY).toISOString().slice(0, 10)

/** Diagnostic overlap, not a conversion funnel. Daily read metadata cannot
 * establish ordering, audience identity, exact revision or successful use. */
export function recallPath(window: LearningProfileWindow, signals: LearningSignals, targets: ReadonlySet<string>,
  channel: 'wiki' | 'skill' | 'log', complete: boolean): RecallPathProfile {
  const start = Math.floor(window.asOf / DAY) - window.days
  const fromDay = date(start), throughDay = date(Math.floor((window.asOf - 1) / DAY))
  const until = date(Math.ceil(window.asOf / DAY))
  const hint = channel === 'log' ? 'logBrief' : channel === 'skill' ? 'skillHint' : 'wikiHint'
  const read = channel === 'log' ? 'logRead' : channel === 'skill' ? 'skillRead' : 'wikiRead'
  const ranges: [string, string, string][] = Array.from(targets, name => [name, fromDay, until])
  const hints = signals.firstDays(hint, ranges, window.signal), reads = signals.firstDays(read, ranges, window.signal)
  let hintOnly = 0, readOnly = 0, both = 0, neither = 0
  for (const target of targets) {
    const hinted = hints.has(target)
    const opened = reads.has(target)
    if (hinted && opened) both++
    else if (hinted) hintOnly++
    else if (opened) readOnly++
    else neither++
  }
  return { fromDay, throughDay, signalsSince: new Date(signals.since).toISOString(),
    partial: signals.since > start * DAY || signals.incomplete(fromDay, until) || !complete,
    targets: targets.size, hintOnly, readOnly, both, neither,
    evidence: 'Touched targets vs ordinary runtime hints and reads on intersecting UTC dates. Same-day order, actual exposure, search and usefulness unknown. Missing signals are not non-use.' }
}

// Match both channels against exactly the same targets and full follow-up days.
export function matureCohort(window: LearningProfileWindow, days: number, channel: 'wiki' | 'skill' | 'log', signals: LearningSignals, complete: boolean) {
  const until = Math.floor(window.asOf / DAY) - days, from = until - window.days
  const anchors = new Map<string, number>()
  return {
    include(path: string, day: number) {
      if (day >= from && day < until) anchors.set(path, Math.min(day, anchors.get(path) ?? day))
    },
    summary() {
      const ranges: [string, string, string][] = []
      let knownGap = !complete, instrumented = anchors.size > 0
      for (const [path, day] of anchors) {
        const start = date(day + 1), end = date(day + 1 + days)
        if (signals.since > (day + 1) * DAY) instrumented = false
        if (signals.incomplete(start, end)) knownGap = true
        ranges.push([path, start, end])
      }
      const reads = signals.firstDays(`${channel}Read`, ranges, window.signal)
      const hints = instrumented && !knownGap
        ? signals.firstDays(channel === 'log' ? 'logBrief' : `${channel}Hint`, ranges, window.signal) : undefined
      let delay = 0, both = 0
      for (const [target, first] of reads) {
        delay += Date.parse(first) / DAY - anchors.get(target)!
        if (hints?.has(target)) both++
      }
      return { anchorFromDay: date(from), anchorUntilDayExclusive: date(until), eligibleTargets: anchors.size,
        observedTargets: reads.size, meanFirstReadDays: reads.size ? delay / reads.size : null,
        knownGap,
        hints: hints ? { hintedTargets: hints.size, hintedAndRead: both } : null }
    },
  }
}

export function reflectionProfile(batches: readonly LearningBatch[], window: LearningProfileWindow, signals: LearningSignals,
  complete: boolean, pipeline: 'reflector' | 'encapsulator' = 'reflector'): ReflectionProfile {
  const receipts: [string, string, string][] = []
  const revisions = new Map<string, Set<string>>(), logs = new Set<string>()
  let repeatedRevisions = 0, unanchoredReceipts = 0, decisionEvaluations = 0
  const week = matureCohort(window, 7, 'wiki', signals, complete), month = matureCohort(window, 30, 'wiki', signals, complete)
  const logWeek = matureCohort(window, 7, 'log', signals, complete), logMonth = matureCohort(window, 30, 'log', signals, complete)
  // Unlike Wiki/Skill reads, log reads have no legacy index. Missing collection
  // must not look like zero reads for a mature historical sample.
  const logSummary = (cohort: typeof logWeek) => {
    const result = cohort.summary()
    return result.eligibleTargets && !result.hints ? null : result
  }
  for (const batch of batches) {
    if (batch.excluded || batch.pipeline !== pipeline) continue
    const touched = batch.attempts.some(id => window.selected.has(id))
    const attempt = batch.attempts.at(-1)
    const at = batch.state === 'done' && attempt ? window.lastActivity.get(attempt) : undefined
    if (!touched && at === undefined) continue
    if (touched) decisionEvaluations += batch.evaluated.length
    for (const log of batch.events) {
      if (!/^[a-f0-9]{64}$/.test(log.id)) continue
      if (touched) logs.add(log.id)
      if (at !== undefined) {
        logWeek.include(log.id, Math.floor(at / DAY)); logMonth.include(log.id, Math.floor(at / DAY))
      }
    }
    for (const artifact of batch.artifacts) {
      if (artifact.kind !== 'memory') continue
      const path = /^memory\/((?:topics|concepts|tools|identities|decisions)\/[^/]+\.md)$/.exec(artifact.path)?.[1]
      if (path && at !== undefined) {
        week.include(path, Math.floor(at / DAY)); month.include(path, Math.floor(at / DAY))
      }
      if (!touched) continue
      receipts.push([batch.id, artifact.path, artifact.revision])
      if (!path || at === undefined) unanchoredReceipts++
      if (!path) continue
      const seen = revisions.get(path) ?? new Set<string>()
      if (seen.has(artifact.revision)) repeatedRevisions++
      seen.add(artifact.revision)
      revisions.set(path, seen)
    }
  }
  return { memoryReceipts: receipts.length, uniqueTargets: revisions.size, revisedTargets: [...revisions.values()].filter(s => s.size > 1).length,
    repeatedRevisions, writes: signals.operations(receipts, window.signal), decisionEvaluations, unanchoredReceipts,
    recalledWithin7d: week.summary(), recalledWithin30d: month.summary(),
    logRecalledWithin7d: logSummary(logWeek), logRecalledWithin30d: logSummary(logMonth),
    wikiPath: recallPath(window, signals, new Set(revisions.keys()), 'wiki', complete),
    logPath: recallPath(window, signals, logs, 'log', complete), indexCoverage: complete ? 'complete' : 'partial',
    evidence: 'Latest receipt per path per touched batch including unfinished writes. Mature cohorts use earliest acknowledged anchor per Wiki path within each cohort, by final completed attempt last activity; first active body read in following 7/30 full UTC days. Same path does not establish revision, correction or usefulness.' }
}
