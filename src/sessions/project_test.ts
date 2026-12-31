import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { FolderRegistry } from '../folders/registry.ts'
import { localFolderWorkdirRef } from './locality.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { Bus } from '../bus/bus.ts'
import { AgentTypesManager } from '../agent/types/manager.ts'
import { IdentityManager } from '../agent/identity.ts'
import { ContextBuilder } from '../agent/context/builder.ts'
import { BackgroundTaskManager } from '../agent/background-task.ts'
import { EventService } from '../events/service.ts'
import { HandoffManager } from './handoff/manager.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { Tools } from '../tools/registry.ts'
import { SessionManager } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { channelSessionId } from '../bus/events.ts'
import { createProjectScope, getProjectScope } from '../projects/scope.ts'

test('project manager persists ownership and rejects foreign lineage, folders, input and bot addresses', async t => {
  await withTempWorkspace(async root => {
    const workspace = join(root, 'home')
    const bus = new Bus()
    const store = new JsonlSessionStore(join(workspace, '.sessions'))
    await store.init()
    const provider: LLMProvider = {
      name: 'fixture', listModels: () => [],
      chat: async () => { throw new Error('No model call expected') },
    }
    const events = new EventService(workspace, bus, async () => { throw new Error('No delivery expected') })
    const backgroundTasks = new BackgroundTaskManager(bus, events)
    const handoffManager = new HandoffManager(provider, 100000, {}, workspace, store)
    const agentTypes = new AgentTypesManager(workspace)
    await agentTypes.load()
    const context = new ContextBuilder(workspace)
    let observedAddress: unknown
    context.register({
      name: 'fixture',
      getPromptSection: ctx => {
        observedAddress = ctx.channelAddress
        return ''
      },
    })
    const scope = createProjectScope('org-a')
    const registry = new FolderRegistry(workspace)
    await registry.init()
    const register = async (name: string) => {
      const path = join(root, name)
      await mkdir(path)
      return registry.register(path)
    }
    const a = await register('folder-a')
    const b = await register('folder-b')
    const workdir = localFolderWorkdirRef(a.id)
    const manager = new SessionManager({
      projectId: 'org-a', scope, ownsFolder: id => !!registry.get(id),
      assertSessionFolder: state => registry.assertSessionFolder(state),
      ownsWorkdir: ref => !!registry.lookupWorkdir(ref)?.workdir,
      workdirLookup: ref => registry.lookupWorkdir(ref) ?? { node: 'online' },
      workspace, store, bus, provider, events, backgroundTasks, handoffManager, agentTypes,
      identity: new IdentityManager(workspace), context, tools: new Tools(workspace),
    })
    try {
      await manager.start()
      await manager.buildSession('web:root', undefined, { folderId: a.id, workdir })
      await manager.buildSession('web:child', { id: 'web:root', index: 0 })
      assert.equal((await store.getState('web:child'))?.projectId, 'org-a')
      assert.equal((await store.getState('web:child'))?.folderId, a.id)
      assert.deepEqual((await store.getState('web:child'))?.workdir, workdir)
      await assert.rejects(manager.buildSession('web:rejected', undefined, { folderId: 'foreign-folder' }), { code: 'folder_access_revoked' })
      for (const fields of [{ reportTo: 'web:foreign' }, { workspaceRoot: 'web:foreign' }, { workdir: localFolderWorkdirRef('foreign-folder') }]) {
        await assert.rejects(manager.buildSession('web:rejected', undefined, fields), /project/)
      }
      await assert.rejects(manager.buildSession('web:rejected', { id: 'web:foreign' }), /project/)
      for (const fields of [{ folderId: b.id }, { folderId: b.id, workdir }]) {
        await assert.rejects(manager.buildSession('web:rejected', { id: 'web:root' }, fields), { code: 'folder_workdir_mismatch' })
        assert(!await store.getState('web:rejected'))
      }
      const foreignBot = channelSessionId({ projectId: 'org-b', botInstanceId: 'bot', platform: 'qq', conversationId: 'room' })
      await assert.rejects(manager.buildSession(foreignBot), /project/)
      const ownAddress = { projectId: 'org-a', botInstanceId: 'bot-a', platform: 'qq', conversationId: 'room' } as const
      const ownBot = channelSessionId(ownAddress)
      const { botInstanceId, ...origin } = ownAddress
      await manager.buildSession(ownBot, undefined, {
        channelSource: { ...origin, version: 1, kind: 'group', connectionId: botInstanceId },
      })
      await manager.getContext({ sessionId: ownBot })
      assert.deepEqual(observedAddress, ownAddress)
      await manager.buildSession('web:reporter', undefined, { mode: 'task', reportTo: 'web:root' })
      const reportScope = Promise.withResolvers<string | undefined>()
      t.mock.method(events, 'emit', async () => { reportScope.resolve(getProjectScope()?.projectId) })
      bus.emit('session.turn.finished', {
        sessionId: 'web:reporter', turnId: 'fixture-turn', inputId: 'fixture-input',
        source: { kind: 'session', sessionId: 'web:root' }, status: 'completed', content: 'Scoped completion',
      })
      assert.equal(await reportScope.promise, 'org-a')
      assert.equal(manager.canSendSessionMessage('web:foreign', 'web:root'), false)
      assert.equal(manager.canReceiveSessionMessage('web:foreign'), false)
      await assert.rejects(manager.addChild('web:root', 'web:foreign'), /project/)
      await assert.rejects(manager.deliver('web:root', {
        kind: 'message', id: 'foreign', timestamp: new Date().toISOString(), policy: 'queue', content: 'blocked',
        source: { kind: 'session', sessionId: 'web:foreign' },
      }), /project/)
      assert.equal((await store.getState('web:root'))?.projectId, 'org-a')
      const controller = new AbortController()
      const buildSession = manager.buildSession.bind(manager)
      t.mock.method(manager, 'buildSession', async (...args: Parameters<typeof buildSession>) => {
        const session = await buildSession(...args)
        controller.abort()
        return session
      })
      await assert.rejects(manager.startSession({
        agentType: 'reflector', chatId: 'cancelled-learning', task: 'Do not dispatch', signal: controller.signal,
      }), { name: 'AbortError' })
      assert.equal((await store.getState('heartbeat:cancelled-learning'))?.executionStatus, 'cancelled')
    } finally {
      await manager.stop()
      await handoffManager.stop()
      await backgroundTasks.stop()
      await events.stop()
      bus.stopAll()
      scope.close()
    }
  })
})

