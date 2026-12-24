import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isOwnerSession } from './owner-policy.ts'
import type { SessionState } from './session-store.ts'
test('owner session eligibility preserves non-default Project and legacy durable mode but rejects children and foreign actors', () => {
  const state: SessionState = {sessionId:'web:owner',projectId:'non-default',segmentIndex:0}
  assert.equal(isOwnerSession(state,'non-default'),true)
  assert.equal(isOwnerSession({...state,mode:'session'},'non-default'),true)
  for (const patch of [{projectId:'default'},{sessionId:'discord:owner'},{parentSessionId:'web:parent'},{mode:'task' as const},{mode:'call' as const}]) {
    assert.equal(isOwnerSession({...state,...patch},'non-default'),false)
  }
})

test('BOT ownership follows only live same-Project Web execution lineage', async () => {
  const { botWebExecutionOwner } = await import('./owner-policy.ts')
  const root: SessionState = {sessionId:'web:root',projectId:'p',segmentIndex:0}
  const states = new Map<string, SessionState>([[root.sessionId, root]])
  const owner = (id: string) => botWebExecutionOwner(id, 'p', id => states.get(id))
  assert.equal(owner('web:root'), 'web:root')
  for (const mode of ['session','task','call'] as const) {
    const id = `virtual:${mode}`
    states.set(id, {...root,sessionId:id,mode,parentSessionId:'web:root'})
    assert.equal(owner(id),'web:root')
  }
  states.set('virtual:nested',{...root,sessionId:'virtual:nested',mode:'call',parentSessionId:'virtual:task'})
  assert.equal(owner('virtual:nested'),'web:root')
  for (const patch of [{projectId:'foreign'}, {automation:{}}, {sessionId:'qq:service'}, {parentSessionId:'missing'}, {parentSessionId:'virtual:bad'}, {parentSessionId:undefined,workspaceRoot:'web:root'}, {parentSessionId:undefined,parent:{id:'web:root'}}]) {
    const state = {...root,sessionId:'virtual:bad',mode:'task',parentSessionId:'web:root',...patch} as SessionState
    states.set(state.sessionId,state)
    assert.equal(owner(state.sessionId), undefined)
  }
})

test('device ownership admits continuations and call/task lineage only, without relaxing direct-owner capabilities', async () => {
  const { deviceWebExecutionOwner, isDirectOwnerTurn } = await import('./owner-policy.ts')
  const root: SessionState = { sessionId: 'web:root', projectId: 'p', segmentIndex: 0 }
  const states = new Map<string, SessionState>([[root.sessionId, root]])
  const owner = (id: string) => deviceWebExecutionOwner(id, 'p', id => states.get(id))
  assert.equal(owner(root.sessionId), root.sessionId)
  for (const mode of ['call', 'task'] as const) {
    states.set(`virtual:${mode}`, { ...root, sessionId: `virtual:${mode}`, mode, parentSessionId: root.sessionId })
    assert.equal(owner(`virtual:${mode}`), root.sessionId)
  }
  states.set('call:nested', { ...root, sessionId: 'call:nested', mode: 'call', parentSessionId: 'virtual:task' })
  assert.equal(owner('call:nested'), root.sessionId)
  for (const patch of [
    { projectId: 'foreign' }, { automation: {} }, { statePersistence: {} }, { serviceGeneration: 'service' },
    { channelSource: {} }, { channelBoundary: {} }, { sessionId: 'discord:child' }, { mode: 'session' },
    { parentSessionId: 'missing' }, { parentSessionId: 'virtual:bad' },
    { parentSessionId: undefined, parent: { id: root.sessionId } },
    { parentSessionId: undefined, workspaceRoot: root.sessionId },
  ]) {
    const state = { ...root, sessionId: 'virtual:bad', mode: 'task', parentSessionId: root.sessionId, ...patch } as SessionState
    states.set(state.sessionId, state)
    assert.equal(owner(state.sessionId), undefined, JSON.stringify(patch))
  }
  for (const patch of [{ automation: {} }, { projectId: 'other' }, { channelSource: {} }, { serviceGeneration: 'service' }]) {
    states.set(root.sessionId, { ...root, ...patch } as SessionState)
    assert.equal(owner('call:nested'), undefined)
  }
  for (const inputSource of ['background', 'session', 'system'] as const) {
    assert.equal(isDirectOwnerTurn({ sessionId: root.sessionId, channel: 'web', admin: true, inputSource } as Parameters<typeof isDirectOwnerTurn>[0]), false)
  }
})

test('member device summaries follow only controlled lineage from a personal Web member root', async () => {
  const { deviceMemberViewer, deviceWebExecutionOwner } = await import('./owner-policy.ts')
  const { runTeam } = await import('../identity/team.ts')
  const root: SessionState = { sessionId: 'web:member', projectId: 'p', segmentIndex: 0 }
  const task: SessionState = { ...root, sessionId: 'virtual:task', parentSessionId: root.sessionId, mode: 'task' }
  const call: SessionState = { ...root, sessionId: 'call:nested', parentSessionId: task.sessionId, mode: 'call' }
  const states = new Map([root, task, call].map(state => [state.sessionId, state]))
  const lookup = (id: string) => states.get(id)
  const canView = (id: string) => deviceMemberViewer(id, 'p', lookup)
  assert.equal(canView(root.sessionId), false)
  const legacy = { isMember: () => false, owner: () => 'admin' }
  for (const actor of ['admin', 'other']) runTeam(legacy as unknown as Parameters<typeof runTeam>[0], actor, () => {
    assert.equal(canView(call.sessionId), actor === 'admin')
    assert.equal(deviceWebExecutionOwner(call.sessionId, 'p', lookup), undefined)
  })
  const store = { isMember: (project: string, id: string) => project === 'p' && id === root.sessionId }
  runTeam(store as Parameters<typeof runTeam>[0], 'member', () => {
    for (const id of states.keys()) {
      assert.equal(canView(id), true)
      assert.equal(deviceWebExecutionOwner(id, 'p', lookup), undefined)
    }
    for (const patch of [{ mode: 'session' }, { automation: {} }, { channelSource: {} }, { serviceGeneration: 'bot' },
      { projectId: 'other' }, { parentSessionId: call.sessionId }, { parentSessionId: 'missing' }]) {
      states.set(task.sessionId, { ...task, ...patch } as SessionState)
      assert.equal(canView(call.sessionId), false)
    }
    states.set(task.sessionId, task)
    for (const patch of [{ parent: {} }, { mode: 'task' }, { channelBoundary: {} }, { automation: {} }]) {
      states.set(root.sessionId, { ...root, ...patch } as SessionState)
      assert.equal(canView(call.sessionId), false)
    }
  })
})
