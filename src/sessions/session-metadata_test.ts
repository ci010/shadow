import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import { Bus } from '../bus/bus.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { canUseSessionNotes, parseSessionFocus, selfSessionMetadata, sessionTopic } from './session-metadata.ts'
import { sessionMetadata } from '../vfs/session-index.ts'
import { sessionTopicSequence } from './lightweight-topic.ts'
import { runtimeContextEvent } from './runtime-context-event.ts'
import { physicalSessionId } from './session-identity.ts'

test('session notes require ordinary Project-owned Web identity, including legacy sessions without mode', () => {
  const base = { sessionId: 'web:self', projectId: 'p', segmentIndex: 0, sessionNotes: 'private' }
  assert.ok(canUseSessionNotes(base, 'p'))
  assert.equal(canUseSessionNotes(base, 'other'), false)
  for (const overrides of [{ mode: 'task' }, { mode: 'call' }, { sessionId: 'discord:group' }, { parentSessionId: 'web:parent' },
    { automation: {} }, { automaticWork: {} }, { statePersistence: {} }, { channelBoundary: {} }, { task: {} }]) {
    const state = { ...base, ...overrides } as typeof base
    assert.equal(canUseSessionNotes(state, 'p'), false)
    assert.equal('sessionNotes' in selfSessionMetadata(state), false)
  }
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: session notes are private, survive segment rotation and clear explicitly`, async () => withTempWorkspace(async workspace => {
    const id = 'web:self'
    const store = new Store(join(workspace, 'sessions'))
    await store.init()
    let blocked = false
    const sessions = new SessionManager({ workspace, store, bus: new Bus(), projectId: 'p',
      assertSessionFolder: () => { if (blocked) throw new Error('Folder denied') },
      agentTypes: { resolve: () => ({ name: 'general' }), refresh: async () => {} },
    } as unknown as SessionManagerDeps)
    try {
      await store.saveState(id, { sessionId: id, projectId: 'p', mode: 'session', segmentIndex: 0 })
      await sessions.start()
      const write = (sessionNotes: unknown) => sessions.updateSelfMetadata(id, { sessionNotes })
      await write('  private note  ')
      await sessions.updateSelfMetadata(id, { completed: true })
      const state = sessions.getSessionState(id)!
      assert.equal(selfSessionMetadata(state).sessionNotes, 'private note')
      assert.equal('sessionNotes' in sessions.listSessions()[0], false)
      assert.equal('sessionNotes' in sessions.historySessionSummary(state), false)
      assert.deepEqual(sessionMetadata(state), ['topic: (not set)'])
      blocked = true
      await assert.rejects(write(null), /Folder denied/)
      blocked = false
      for (const invalid of [1, {}, [], true, 'x'.repeat(2001)]) {
        await assert.rejects(write(invalid), /sessionNotes/)
        await assert.rejects(store.saveState(id, { ...state, sessionNotes: invalid as never }), /sessionNotes/)
      }
      await sessions.stop()
      await store.saveState(id, { ...(await store.getState(id))!, segmentIndex: 1 })
      await sessions.start()
      assert.equal(sessions.getSessionState(id)?.sessionNotes, 'private note')
      for (const clear of ['  ', null]) {
        await write('x'.repeat(2000))
        await write(clear)
        assert.equal('sessionNotes' in selfSessionMetadata(sessions.getSessionState(id)!), false)
        assert.equal((await store.getState(id))?.sessionNotes, undefined)
      }
      await write('before reset')
      const snapshot = await runtimeContextEvent([], 'session-notes', 'private agreement', workspace)
      await store.appendMessages(physicalSessionId(sessions.getSessionState(id)!), [
        { ...snapshot!, timestamp:new Date().toISOString() },
        { ...(await runtimeContextEvent([], 'team', 'private roster', workspace))!, timestamp:new Date().toISOString() },
        { role:'user', content:'Shared history', timestamp:new Date().toISOString() },
      ])
      await sessions.buildSession('web:fork', { id, physicalId:physicalSessionId(sessions.getSessionState(id)!), index: 2 }, { mode: 'session' })
      const fork = JSON.stringify((await sessions.getHistory('web:fork')).messages)
      assert.match(fork, /Shared history/)
      assert.doesNotMatch(fork, /private agreement|private roster/)
      assert.equal((await store.getState('web:fork'))?.sessionNotes, undefined)
      assert.equal(await sessions.clearSessionContext(id), 'cleared')
      assert.equal(sessions.getSessionState(id)?.sessionNotes, undefined)
      assert.equal((await store.getState(id))?.sessionNotes, undefined)
    } finally { await sessions.stop(); store.close?.() }
  }))

  test(`${Store.name}: canonical topic overrides old titles and focus survives reopening`, async () => withTempWorkspace(async home => {
    const directory = join(home, 'sessions')
    const topic = 'Stable topic'
    let store = new Store(directory)
    await store.init()
    try {
      await store.saveState('web:metadata', { sessionId: 'web:metadata', segmentIndex: 0, mode: 'session', name: 'Historical title', topic, description: 'Old description is not focus' })
      const old = (await store.getState('web:metadata'))!
      assert.deepEqual(selfSessionMetadata(old), { topic: 'Stable topic', focus: '', completed: false })
      assert.equal(sessionTopic({ name: 'Historical title' }), 'Historical title')
      assert.deepEqual(sessionMetadata(old), ['topic: Stable topic'])
      const sequence = sessionTopicSequence(old)
      await store.saveState(old.sessionId, { ...old, focus: 'Debugging a subtask' })
      store.close?.()
      store = new Store(directory)
      await store.init()
      const saved = (await store.getState(old.sessionId))!
      assert.deepEqual(saved.topic, topic)
      assert.equal(saved.description, 'Old description is not focus')
      assert.deepEqual(selfSessionMetadata(saved), { topic: 'Stable topic', focus: 'Debugging a subtask', completed: false })
      assert.notEqual(sessionTopicSequence(saved), sequence)
      assert.deepEqual(sessionMetadata(saved), ['topic: Stable topic', 'focus: Debugging a subtask'])
      assert.deepEqual(sessionMetadata({ ...saved, focus: 'Stable topic' }), ['topic: Stable topic'])
      await store.saveState(saved.sessionId, { ...saved, focus: '' })
      assert.equal((await store.getState(saved.sessionId))!.focus, '')
      await assert.rejects(store.saveState(saved.sessionId, { ...saved, focus: 42 as never }))
      await assert.rejects(store.saveState(saved.sessionId, { ...saved, focus: 'x'.repeat(4001) }))
    } finally { store.close?.() }
  }))
}

test('focus validation and task discovery adaptation do not reinterpret descriptions', () => {
  assert.equal(parseSessionFocus('  Current step  '), 'Current step')
  assert.throws(() => parseSessionFocus(null), /Focus/)
  const task = { sessionId: 'task', segmentIndex: 0, mode: 'task' as const, name: 'Parent task title', description: 'Parent task discovery' }
  assert.deepEqual(selfSessionMetadata(task), { topic: 'Parent task title', focus: '', completed: false })
  assert.deepEqual(sessionMetadata(task), ['topic: Parent task title', 'description: Parent task discovery'])
})
