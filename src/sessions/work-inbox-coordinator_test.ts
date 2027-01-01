import assert from 'node:assert/strict'
import test from 'node:test'
import type { WorkKickoffReceipt } from '../initiatives/work-kickoff.ts'
import type { SessionInput } from './input.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionState, SessionStore } from './session-store.ts'
import { WorkInboxCoordinator, type WorkInboxHost } from './work-inbox-coordinator.ts'

function fixture() {
  const target = `web:chat-work-${'a'.repeat(40)}`, id = `work-start:${'a'.repeat(40)}`
  const key = 'work:00000000-0000-4000-8000-000000000001'
  const entry: WorkKickoffReceipt = {
    key, target, revision: 1, state: 'pending',
    input: { id, kind: 'message', policy: 'queue', timestamp: '2026-01-01T00:00:00.000Z', content: 'assignment',
      source: { kind: 'event', eventId: id, type: 'work-assignment', source: 'system' } },
  }
  const state = { sessionId: target, projectId: 'project', segmentIndex: 1, physicalIdVersion: 2,
    mode: 'session', agentType: 'general', automaticWork: { key } } as SessionState
  const history = new Map<string, unknown[]>()
  const store = {
    async *readSessionLog(physical: string, options: { strict: boolean }) {
      assert.equal(options.strict, true)
      yield* history.get(physical) ?? []
    },
  } as unknown as SessionStore
  const alignment = {
    get: () => ({ assignee: target, assignmentRevision: 1, automaticExecution: { inputId: id }, status: 'active' }),
    store: {
      pendingWorkKickoffs: () => entry.state === 'pending' ? [entry] : [],
      workKickoff: () => entry,
      recordWorkKickoff(inputId: string, physical: string) {
        assert.equal(inputId, id)
        entry.state = 'recorded'
        entry.physicalId = physical
      },
      inspectWorkKickoff(inputId: string, reason: string) {
        assert.equal(inputId, id)
        entry.state = 'inspect'
        entry.inspectReason = reason
      },
      pendingWorkNotifications: () => [{ target }],
    },
  } as unknown as ReturnType<WorkInboxHost['alignment']>
  const notifications: SessionInput[] = []
  const host: WorkInboxHost = {
    projectId: () => state.projectId, states: () => ({ [target]: state }), getSessionState: () => state,
    alignment: () => alignment, store: () => store, inputs: () => ({ get: () => null, invalidatePending: async () => {} }),
    resolveSessionIdentity: id => id, hasSession: () => true, isSessionBusy: () => false,
    prepareRecovery: async () => assert.fail('active sessions are not recovered'),
    hasActiveCall: () => false, isWaitingForExternalExecution: () => false,
    assertHistoryWritable() {}, assertFolderAccess() {},
    async deliver(sessionId, input) {
      notifications.push(input)
      return { status: 'accepted', sessionId, inputId: input.id }
    },
    async deliverKickoff() { throw new Error('Unexpected kickoff delivery') },
  }
  return { inbox: new WorkInboxCoordinator(host), entry, state, history, notifications }
}

test('startup reconciles the stamped segment, refusing duplicate evidence across segments', async () => {
  for (const duplicate of [false, true]) {
    const { inbox, state, history, entry } = fixture()
    const { input, target, key, revision } = entry
    const previous = physicalSessionId(state, 0)
    entry.physicalId = previous
    const row = { role: 'user', timestamp: input.timestamp, work_kickoff: { id: input.id, target, key, revision },
      content: [{ type: 'text', text: 'event' }, { type: 'text', text: input.content }] }
    history.set(previous, [row])
    if (duplicate) history.set(physicalSessionId(state), [row])
    const reasons: (string | undefined)[] = []
    inbox.setAutomaticWorkAdmission(async () => assert.fail('must not replay'), async (_, reason) => { reasons.push(reason) })
    await inbox.recoverAutomaticWorkKickoffs()
    assert.equal(entry.state, duplicate ? 'inspect' : 'recorded')
    assert.equal(entry.physicalId, previous)
    if (duplicate) assert.match(entry.inspectReason!, /Ambiguous automatic kickoff history/)
    assert.deepEqual(reasons, duplicate ? [entry.inspectReason] : [])
  }
})

test('accepted kickoff and notice claims coalesce until release; stop cancels the next wake', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { inbox, entry, notifications } = fixture()
  let admissions = 0
  inbox.setAutomaticWorkAdmission(async (sessionId, input) => {
    admissions++
    return { status: 'accepted', sessionId, inputId: input.id }
  })
  async function wake() {
    inbox.wakeAutomaticWorkKickoffs()
    t.mock.timers.tick(1)
    await inbox.settled()
    await inbox.recoverWorkNotifications()
  }
  await wake()
  await wake()
  assert.equal(admissions, 1)
  assert.equal(notifications.length, 1)
  inbox.release(entry.target)
  await wake()
  assert.equal(admissions, 2)
  assert.equal(notifications.length, 2)
  assert.notEqual(notifications[0].id, notifications[1].id)
  inbox.release(entry.target)
  inbox.wakeAutomaticWorkKickoffs(20)
  inbox.stop()
  t.mock.timers.tick(21)
  await wake()
  assert.equal(admissions, 2)
  assert.equal(notifications.length, 2)
  inbox.start()
  await wake()
  assert.equal(admissions, 3)
  assert.equal(notifications.length, 3)
})
