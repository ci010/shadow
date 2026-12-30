import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { InferenceSettings } from '../agent/llm-config.ts'
import { TestCronService } from '../cron/testing.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { scheduleAuthoring } from './schedule-authoring.ts'

const context = { sessionId: 'owner', projectId: 'fixture', inputSource: 'user', signal: new AbortController().signal } as ExecutionContext
async function fixture(directory: string, onValidation?: () => void) {
  const cron = new TestCronService(directory)
  cron.setHandler(async () => {})
  await cron.start()
  const origin = { projectId: 'fixture', workspaceRoot: 'initial', folderId: 'original',
    workdir: { version: 2, nodeId: 'remote', workdirId: 'original' } }
  const validated: InferenceSettings[] = []
  const checked: string[] = []
  const sessions = {
    getSessionState: () => origin,
    assertCanScheduleSession: (_: string, target: string) => {
      checked.push(target)
      if (!['owner', 'peer'].includes(target)) throw new Error('Target forbidden')
    },
    validateExecutionInference: async (settings: InferenceSettings) => {
      validated.push(settings)
      await Promise.resolve()
      onValidation?.()
      if (settings.model === 'unsupported') throw new Error('Unsupported model')
    },
    getAutomationInference: (agent: string, overrides: InferenceSettings) => ({ model: agent === 'general' ? 'project-default' : 'custom', ...overrides }),
  } as unknown as SessionManager
  const author = scheduleAuthoring(cron.workflow, cron, sessions, agent => agent === 'general' ? {} : agent === 'writer' ? { model: 'custom', reasoningEffort: 'low' } : undefined)
  const patch = (expectedRevision: number, args: Record<string, unknown>) => author('schedule-update', { id: cron.listJobs()[0].id, expectedRevision, ...args }, context)
  return { cron, origin, validated, checked, author, patch }
}

test('fresh patches validate inherited inference, preserve locality and expose effective defaults and preview', () => withTempWorkspace(async directory => {
  const { cron, origin, author, patch, validated } = await fixture(directory)
  try {
    const result = await author('schedule-create', { name: 'Report', schedule: '0 9 * * *', timezone: 'Asia/Shanghai', task: 'Draft',
      session: 'fresh', agentType: 'writer', effort: 'high', once: true }, context)
    const job = cron.listJobs()[0]
    assert.deepEqual(validated[0], { model: 'custom', reasoningEffort: 'high' })
    assert.equal(job.model, undefined)
    assert.equal(job.reasoningEffort, 'high')
    assert.equal(cron.schedulePreview(job.id).nextRuns.length, 1)
    assert.deepEqual(result, { id: job.id, revision: 1, definitions: cron.workflow.snapshot('owner').definitions,
      receipt: `Created job ${job.id} with schedule "0 9 * * *" (fresh session per run)`, preview: cron.schedulePreview(job.id),
      effective: { name: 'Report', schedule: '0 9 * * *', task: 'Draft', session: 'fresh', once: true, timezone: 'Asia/Shanghai',
        intervalAnchor: undefined, agentType: 'writer', model: 'custom', effort: 'high', attention: { mode: 'never' } } })
    origin.workspaceRoot = 'changed'; origin.folderId = 'changed'; origin.workdir.workdirId = 'changed'
    await patch(1, { model: 'new', task: 'Rewrite' })
    assert.deepEqual(validated.at(-1), { model: 'new', reasoningEffort: 'high' })
    assert.deepEqual(cron.listJobs()[0], { ...job, enabled: job.enabled, model: 'new', task: 'Rewrite' })
    const before = cron.listJobs()
    await assert.rejects(patch(1, { task: 'Stale' }), /revision conflict/)
    await assert.rejects(patch(2, { model: 'unsupported' }), /Unsupported model/)
    for (const bad of [{ effort: 'extreme' }, { model: ' ' }, { timezone: '+08:00' }, { timezone: 'unknown/zone' }, { targetSessionId: 'peer' },
      { once: 'false' }, { intervalAnchor: 'now' }, { task: null }, { schedule: 'every 0m' }, { agentType: 'unknown' }]) await assert.rejects(patch(2, bad))
    assert.deepEqual(cron.listJobs(), before)
    const cleared = await patch(2, { agentType: null, model: null, effort: null, timezone: null, once: false }) as { effective: InferenceSettings }
    assert.equal(cleared.effective.model, 'project-default')
    assert.equal(cron.listJobs()[0].model, undefined)
    assert.equal(cron.listJobs()[0].reasoningEffort, undefined)
    assert.equal(cron.listJobs()[0].timezone, undefined)
  } finally { await cron.stop() }
}))

test('partial updates recheck target permissions, drop incompatible fields and distinguish anchored from legacy intervals', () => withTempWorkspace(async directory => {
  const { cron, author, patch, checked } = await fixture(directory)
  try {
    await author('schedule-create', { task: 'Tick', schedule: 'every 7m', targetSessionId: 'peer', urgency: 'debounce', debounce_ms: 42 }, context)
    const original = cron.listJobs()[0]
    assert.ok(original.intervalAnchor)
    await assert.rejects(patch(1, { timezone: 'UTC' }))
    await assert.rejects(patch(1, { model: 'new' }))
    await assert.rejects(patch(1, { targetSessionId: 'other' }), /Target forbidden/)
    const updated = await patch(1, { task: 'Changed' }) as { effective: { inference: string } }
    assert.equal(updated.effective.inference, 'target-owned')
    assert.deepEqual(checked, ['peer', 'other', 'peer'])
    assert.equal(cron.listJobs()[0].event?.content, 'Changed')
    assert.deepEqual(cron.listJobs()[0].event?.delivery, { urgency: 'debounce', debounceMs: 42 })
    assert.equal(cron.listJobs()[0].intervalAnchor, original.intervalAnchor)
    await patch(2, { session: 'fresh', model: 'new', schedule: '0 9 * * *', timezone: 'UTC' })
    const fresh = cron.listJobs()[0]
    assert.equal(fresh.target, undefined); assert.equal(fresh.event, undefined); assert.equal(fresh.intervalAnchor, undefined)
    await patch(3, { session: 'existing', schedule: 'every 1h' })
    const existing = cron.listJobs()[0]
    assert.equal(existing.model, undefined); assert.equal(existing.workdir, undefined); assert.equal(existing.timezone, undefined)
    assert.equal(existing.target?.sessionId, 'owner'); assert.ok(existing.intervalAnchor)
    assert.equal(cron.schedulePreview(existing.id).kind, 'interval')
    await author('schedule-remove', { id: original.id, expectedRevision: 4 }, context)
    const id = cron.addJob({ schedule: 'every 5m', task: 'Legacy', originSessionId: 'owner', target: { sessionId: 'peer' } })
    await patch(1, { task: 'Rename' })
    assert.equal(cron.listJobs()[0].intervalAnchor, undefined)
    assert.equal(cron.schedulePreview(id).kind, 'legacy-aligned')
  } finally { await cron.stop() }
}))

test('role defaults need no catalog lookup; pausing during override validation invalidates the patch', () => withTempWorkspace(async directory => {
  const { cron, author, patch, validated } = await fixture(directory, () => {
    cron.workflow.control('owner', `schedule:${cron.listJobs()[0].id}`, 'pause')
  })
  try {
    await author('schedule-create', { task: 'Draft', schedule: 'every 2h', session: 'fresh', agentType: 'writer' }, context)
    await patch(1, { task: 'Revised' })
    assert.equal(validated.length, 0)
    const before = cron.listJobs()
    await assert.rejects(patch(2, { model: 'override' }), /revision conflict/)
    assert.deepEqual(validated, [{ model: 'override', reasoningEffort: 'low' }])
    assert.deepEqual(cron.listJobs(), before)
    assert.equal(cron.workflow.inspect().definitions[0].revision, 3)
    assert.equal(cron.workflow.inspect().definitions[0].enabled, false)
  } finally { await cron.stop() }
}))
