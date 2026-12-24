import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { RecallIndex } from '../../sessions/recall-index.ts'
import { AutomationProfileService } from '../../cron/profile.ts'
import type { CronService } from '../../cron/service.ts'
import type { SessionManager } from '../../sessions/session-manager.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { createStatsHandler } from '../../vfs/stats.ts'
import { LearningLedger, type LearningLog } from './ledger.ts'

test('encoded stats path separates touched receipts from mature target cohorts and never discloses names', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const { signals } = new RecallIndex(db)
  db.prepare('INSERT INTO skill_read_day VALUES (?,?)').run('private-target', '2026-12-15')
  await withTempWorkspace(async root => {
    const ledger = new LearningLedger(root, 'p')
    const log = { id: 'private-event', path: 'memory/events/sample.jsonl', origin: 'private-origin', who: 'private-author',
      when: '2026-11-01', what: 'private-body' }
    const wiki = { ...log, id: 'snapshot', path: 'memory/topics/private-wiki.md', who: 'knowledge-discovery', origin: 'v:memory/topics/private-wiki.md' }
    const reflection = ledger.create('reflector', [], [])
    ledger.bind(reflection.id, 'private-reflection')
    ledger.log(reflection.id, log)
    const retained = { ...log, id: 'retained' }
    assert.deepEqual(ledger.logsFor('encapsulator', [log, retained, retained]), [retained])
    ledger.propose(reflection.id, 'applied', 'private-summary'); ledger.complete(reflection.id)
    assert.deepEqual(ledger.logsFor('encapsulator', [retained, log]), [log, retained])

    const more = Array.from({ length: 9 }, (_, i) => ({ ...retained, id: `private-extra-${i}` }))
    assert.equal(ledger.logsFor('encapsulator', more).length, 8)
    const feature = 'learning:encapsulator'
    const states: object[] = []
    function attempt(day: string, revision: string, inputs: LearningLog[], missing = false) {
      const batch = ledger.create('encapsulator', [], inputs)
      const sessionId = `private-${states.length}`
      ledger.bind(batch.id, sessionId)
      ledger.artifact(batch.id, { path: 'skills/private-target/SKILL.md', revision, kind: 'skill' })
      ledger.propose(batch.id, 'applied', 'private-summary'); ledger.complete(batch.id)
      states.push({ sessionId, projectId: 'p', executionStatus: 'completed', lastActivityAt: missing ? undefined : `${day}T22:00:00Z`,
        automation: { jobId: feature, runId: sessionId, startedAt: `${day}T20:00:00Z`, config: { source: 'learning' } } })
    }
    attempt('2026-11-21', 'older', [wiki])
    attempt('2026-12-14', 'old', [])
    attempt('2026-12-14', 'old2', [])
    attempt('2026-12-21', 'a', [log, retained, { ...wiki, id: 'snapshot-2' }])
    attempt('2026-12-21', 'b', [{ ...wiki, path: 'unrecognized' }])
    attempt('2026-12-21', 'b', [], true)
    const sessions = { listHistoryStates: async () => states, getAutomationUsage: async () => ({ trackedSessions: 0 }) } as unknown as SessionManager
    ledger.signals = signals
    const profiles = new AutomationProfileService({ listJobs: () => [] } as unknown as CronService, sessions, 'p', undefined,
      () => Date.parse('2026-12-22T12:00:00Z'), id => ledger.outcome(id), {
        encapsulation: window => ledger.profileEncapsulation(window, false, new Set(['private-target'])),
      })
    const { read } = createStatsHandler(sessions, () => ({ assertActor() {} }) as never, { projectId: 'p' } as never, profiles)
    const raw = await read('automations/learning%3Aencapsulator', { projectId: 'p', signal: new AbortController().signal } as never)
    assert.doesNotMatch(raw, /private-/)
    const { encapsulation: result } = JSON.parse(raw)
    assert.equal(result.lastDiscovery.eligible, 10)
    assert.equal(result.lastDiscovery.offered, 8)
    assert.deepEqual(result.inputByOrigin, { reflectorLog: 1, retainedLog: 1, wikiSnapshot: 0, wikiRevision: 1, unknown: 1 })
    assert.deepEqual([result.skillReceipts, result.uniqueSkillTargets, result.revisedTargets, result.repeatedRevisions, result.unanchoredSkillReceipts], [3, 1, 1, 1, 1])
    assert.deepEqual(result.recalledWithin7d, { anchorFromDay: '2026-12-14', anchorUntilDayExclusive: '2026-12-15', eligibleTargets: 1, observedTargets: 1,
      meanFirstReadDays: 1, hints: null, knownGap: true })
    assert.deepEqual(result.recalledWithin30d, { anchorFromDay: '2026-11-21', anchorUntilDayExclusive: '2026-11-22', eligibleTargets: 1, observedTargets: 1,
      meanFirstReadDays: 24, hints: null, knownGap: true })
    assert.equal(result.skillPath.inPublicCatalogNow, 1)
    assert.equal(result.indexCoverage, 'partial')
  })
})
