import assert from 'node:assert/strict'
import test from 'node:test'
import type { Executor } from '../execution/executor.ts'
import { resolveExplicitToolTarget } from '../execution/tool-target.ts'
import type { FolderRecord } from '../folders/contracts.ts'
import { selectFolder } from '../folders/identifier.ts'
import { localFolderWorkdirRef, managedSessionWorkdirRef, resolveSessionLocations } from '../sessions/locality.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { SessionState } from '../sessions/session-store.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { SESSION_CLEANUP_AUTOMATION, WORK_DISPATCH_AUTOMATION } from './defaults.ts'
import { canManageSchedule, independentScheduleLocality, resolveScheduleWorkspace, scheduleOwnerProject } from './schedule-owner.ts'
import type { CronJobDef } from './service.ts'
import { TestCronService } from './testing.ts'
import { withTempWorkspace } from '../testing/workspace.ts'

const context = { projectId: 'fixture', sessionId: 'web:new', inputSource: 'user', channel: 'web', admin: true,
  signal: new AbortController().signal } as ExecutionContext
const ref = { version: 2, nodeId: 'child', workdirId: 'remote-resource' } as const

test('registered local and Child selectors bind only the approved identity, without session roots or paths', async () => {
  const folders: FolderRecord[] = [
    { id: 'local-id', name: 'Local', path: process.cwd(), createdAt: '' },
    { id: 'child-id', name: 'Windows', kind: 'remote', path: 'C:\\never-on-main', createdAt: '', identity: { version: 1, rootId: 'a'.repeat(64), ancestorIds: [] },
      workdir: { ...ref, displayPathSnapshot: 'C:\\never-on-main' } },
  ]
  let revoked = false
  const host: ExecutionContext = { ...context, resolveToolTarget: async (selector, operation) => {
    assert.equal(operation, 'filesystem.read')
    return resolveExplicitToolTarget(process.cwd(), context, target => revoked ? { node: 'revoked' } :
      { node: 'online', workdir: { online: true, path: target.nodeId === 'local' ? process.cwd() : undefined } },
    {} as Executor, selectFolder(folders, selector), operation)
  } }
  assert.deepEqual(await resolveScheduleWorkspace(host, 'local'), { folderId: 'local-id', workdir: localFolderWorkdirRef('local-id') })
  assert.deepEqual(await resolveScheduleWorkspace(host, 'windows'), { folderId: 'child-id', workdir: ref })
  await assert.rejects(resolveScheduleWorkspace(host, 'device:child'), /registered/)
  await assert.rejects(resolveScheduleWorkspace(host, 'C:\\never-on-main'), /Unknown/)
  revoked = true
  await assert.rejects(resolveScheduleWorkspace(host, 'child-id'), /not authorized/)
  await assert.rejects(resolveScheduleWorkspace(host, 'local-id'), /not authorized/)
})

test('missing or inconsistent execution targets never fall back to the author', async () => {
  await assert.rejects(resolveScheduleWorkspace(context, 'local'), /registered/)
  const fileChangeTarget = { nodeId: 'child', workdirId: 'resource', folderId: 'child-id' }
  await assert.rejects(resolveScheduleWorkspace({ ...context, resolveToolTarget: async () => ({ fileChangeTarget, cwd: process.cwd() }) }, 'child-id'), /no Main fallback/)
  await assert.rejects(resolveScheduleWorkspace({ ...context, resolveToolTarget: async () => ({ fileChangeTarget: { ...fileChangeTarget, nodeId: 'local' }, cwd: process.cwd() }) }, 'local'), /identity mismatch/)
})

test('unbound local runs get independent data; unregistered Child workdirs cannot fall back to Main', () => {
  const local = independentScheduleLocality({ workdir: managedSessionWorkdirRef('web:old') })
  assert.deepEqual(local, {})
  const resolved = resolveSessionLocations(process.cwd(), { sessionId: 'cron:new', ...local })
  assert.ok(resolved.workdir.available && resolved.workdir.locality === 'local')
  assert.equal(resolved.workdir.path, resolved.sessionDataDir)
  assert.deepEqual(resolved.workdir.workdir, managedSessionWorkdirRef('cron:new'))
  const remote = { folderId: 'child-id', workdir: ref, initiativeId: 'work', workspaceRoot: 'web:old' }
  assert.deepEqual(independentScheduleLocality(remote), { folderId: 'child-id', workdir: ref, initiativeId: 'work' })
  assert.throws(() => independentScheduleLocality({ workdir: ref }), /no Main fallback/)
  assert.throws(() => independentScheduleLocality({ workdir: { ...ref, workdirId: 'managed-v1:old' } }), /no Main fallback/)
})

function fixture() {
  const states = new Map<string, SessionState>()
  for (const sessionId of ['web:old', 'web:new', 'virtual:other']) {
    states.set(sessionId, { sessionId, projectId: 'fixture', mode: 'session', segmentIndex: 0 })
  }
  const sessions = { getSessionState: (id: string) => states.get(id), isManagedConversation: () => false,
    assertCanScheduleSession: (source: string, target: string) => {
      if (source !== 'web:new' || target !== 'allowed') throw new Error('No messaging permission')
    } } as unknown as SessionManager
  const fresh: CronJobDef = { schedule: 'every 1h', task: 'Draft', session: 'fresh', originSessionId: 'web:old',
    independent: true, ownerProjectId: scheduleOwnerProject(sessions, { ...context, sessionId: 'web:old' }) }
  return { sessions, states, fresh }
}

test('only an authenticated Project owner can manage another conversation’s independent job after deletion', () => {
  const { sessions, states, fresh } = fixture()
  assert.equal(fresh.ownerProjectId, 'fixture')
  assert.ok(canManageSchedule(sessions, context, fresh))
  assert.ok(canManageSchedule(sessions, context, { ...fresh, independent: undefined, ownerProjectId: undefined }))
  states.get('web:old')!.projectId = 'other'
  assert.ok(!canManageSchedule(sessions, context, fresh))
  states.delete('web:old')
  assert.ok(canManageSchedule(sessions, context, fresh))
  for (const override of [{ admin: false }, { channel: 'discord' }, { isGroup: true }, { inputSource: 'event' },
    { projectId: 'other' }, { sessionId: 'virtual:other' }, { sessionId: 'web:unknown' }] as const) {
    assert.equal(scheduleOwnerProject(sessions, { ...context, ...override }), undefined)
    assert.ok(!canManageSchedule(sessions, { ...context, ...override }, fresh))
  }
  for (const override of [{ independent: undefined }, { ownerProjectId: undefined }, { ownerProjectId: 'other' }, { originSessionId: 'virtual:missing' }]) {
    assert.ok(!canManageSchedule(sessions, context, { ...fresh, ...override }))
  }
})

test('existing jobs require peer delivery permission; host schedules are not user jobs', () => {
  const { sessions, fresh } = fixture()
  const existing: CronJobDef = { ...fresh, session: 'existing', independent: undefined, target: { sessionId: 'allowed' } }
  assert.ok(canManageSchedule(sessions, context, existing))
  assert.ok(!canManageSchedule(sessions, context, { ...existing, target: { sessionId: 'denied' } }))
  for (const host of [SESSION_CLEANUP_AUTOMATION, WORK_DISPATCH_AUTOMATION, { ...fresh, source: 'learning' as const },
    { ...existing, event: { type: 'host-action' } }]) {
    assert.ok(!canManageSchedule(sessions, context, { ...host, originSessionId: context.sessionId }))
  }
})

test('restart retains owner evidence without keeping the old conversation alive', () => withTempWorkspace(async directory => {
  const { sessions, states, fresh } = fixture()
  const cron = new TestCronService(directory)
  await cron.start()
  try {
    cron.addJob({ ...fresh, folderId: 'child-id', workdir: ref })
    assert.equal(cron.hasSessionJob('web:old'), false)
  } finally { await cron.stop() }
  states.delete('web:old')
  const restarted = new TestCronService(directory)
  await restarted.start()
  try {
    const [job] = restarted.listJobs()
    assert.deepEqual(job.workdir, ref)
    assert.ok(canManageSchedule(sessions, context, job))
    assert.equal(restarted.hasSessionJob('web:old'), false)
    restarted.addJob({ schedule: 'every 1h', task: 'Legacy', originSessionId: 'web:old', session: 'fresh' })
    assert.ok(restarted.hasSessionJob('web:old'))
  } finally { await restarted.stop() }
}))
