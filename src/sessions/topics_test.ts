import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Hono } from 'hono'
import { FolderRegistry } from '../folders/registry.ts'
import type { FolderRecord } from '../folders/contracts.ts'
import { folderIdentifier } from '../folders/identifier.ts'
import { TopicService, type TopicServiceOptions } from './topics.ts'
import { topicsPlugin } from './topic-routes.ts'
import type { SessionState, SessionStore } from './session-store.ts'
import type { SessionInput } from './input.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import { SearchTool } from '../tools/search.ts'
import { Tools, SessionTools } from '../tools/registry.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { BaseSession } from './base-session.ts'
import { Bus } from '../bus/bus.ts'
import { MessageTool } from '../tools/message.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { createSessionsHandler } from '../vfs/mounts.ts'
import { newChatSessionId } from './new-chat.ts'

test('generated Web IDs retry occupied candidates and stop on exhaustion', () => {
  const checked: string[] = []
  const id = newChatSessionId(candidate => checked.push(candidate) === 1)
  assert.equal(checked.length, 2)
  assert.equal(id, checked[1])
  assert.match(id, /^web:chat-[a-z0-9]{12}$/)
  assert.throws(() => newChatSessionId(() => true), /unused chat ID/)
})

class WebContractSession extends BaseSession {
  run(context: ExecutionContext) {
    return this.runLlmLoop(context, { model: 'synthetic', contextWindow: 32000, temperature: 0 }, context.signal)
  }
}

for (const storage of ['jsonl', 'sqlite'] as const) {
  test(`${storage}: independent topic creation, idempotency, discovery and authorized API`, async t => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const home = await mkdtemp(resolve('.tmp', 'topics-'))
    const folderPath = join(home, 'code')
    await mkdir(folderPath)
    const store: SessionStore = storage === 'jsonl'
      ? new JsonlSessionStore(join(home, 'sessions'))
      : new SqliteSessionStore(join(home, 'sessions'))
    await store.init()
    const folders = new FolderRegistry(home)
    await folders.init()
    const states = new Map<string, SessionState>()
    const deliveries: { sessionId: string; input: SessionInput }[] = []
    const changes: (string | undefined)[] = []
    let failDelivery = false
    let builds = 0
    const validated: unknown[] = []
    const sessions: TopicServiceOptions['sessions'] = {
      async validateExecutionInference(settings) {
        validated.push(settings)
        if (settings.model === 'unsupported') throw new Error('Unsupported model')
      },
      getSessionState: id => states.get(id) ?? null,
      async buildSession(id, parent, fields) {
        builds++
        assert.equal(parent, undefined)
        assert.equal(fields?.parentSessionId, null)
        assert(!states.has(id))
        const state: SessionState = { sessionId: id, segmentIndex: 0, projectId: 'p', ...fields }
        states.set(id, state)
        await store.saveState(id, state)
      },
      assertFolderAccess(id) { assert(states.has(id)) },
      assertInitiativeAccess(id) { if (id !== 'work:f901fba3-4a09-5d9e-98bb-16ab12dea65e') throw new Error('Unknown Project initiative') },
      async updateConversationMetadata(id, topic) {
        const state = states.get(id)
        assert(state)
        state.topic = topic.topic
        state.focus = topic.focus
        await store.saveState(id, state)
      },
      async deliver(sessionId, input) {
        if (failDelivery) throw new Error('synthetic mailbox failure')
        deliveries.push({ sessionId, input })
        return { status: 'accepted', sessionId, inputId: input.id }
      },
    }
    const options: TopicServiceOptions = {
      projectId: 'p', sessions, folders, listStates: async () => [...states.values()],
      firstMessage: async id => id === 'web:legacy' ? 'Legacy release readiness' : null,
      resolveAgent: name => ['general', 'explore', 'encapsulator'].includes(name) ? { defaultMode: 'session' } : undefined,
      changed: id => { changes.push(id) },
    }
    const service = new TopicService(options)
    t.after(async () => {
      await store.close?.()
      await rm(home, { recursive: true, force: true })
    })
    await sessions.buildSession('web:chat-admin', undefined, { mode: 'session', agentType: 'general', parentSessionId: null })
    const { folder } = await service.registerFolder(folderPath)
    const request = {
      requestId: randomUUID(), topic: 'MCP configuration',
      model: 'synthetic', effort: 'high',
      focus: 'MCP configuration and skill declarations',
      folderId: folder.id, workRoot: 'work:f901fba3-4a09-5d9e-98bb-16ab12dea65e', initialMessage: 'Read the selected skill and explain how to configure MCP.',
    }
    await assert.rejects(service.create({ ...request, initiativeId: 'old-slug' }, 'web:chat-admin'), /Unrecognized key/)
    await assert.rejects(service.create({ ...request, workRoot: 'old-slug' }, 'web:chat-admin'), /canonical Work key/)
    const [created, retry] = await Promise.all([
      service.create(request, 'web:chat-admin'), service.create(request, 'web:chat-admin'),
    ])
    assert.equal(created.sessionId, retry.sessionId)
    for (const receipt of [created, retry]) assert.deepEqual([receipt.model, receipt.effort], ['synthetic', 'high'])
    assert.equal(created.conversationUrl, `/projects/p/chat/${encodeURIComponent(created.sessionId)}`)
    assert.equal(created.initialMessageStatus, 'accepted')
    assert.equal(retry.initialMessageStatus, 'not_replayed')
    assert.equal(deliveries.length, 1)
    assert.deepEqual(deliveries[0].input.source, { kind: 'session', sessionId: 'web:chat-admin' })
    const saved = states.get(created.sessionId)
    assert(saved)
    assert.equal(saved.parentSessionId, null)
    assert.equal(saved.parent, undefined)
    assert.equal(saved.workspaceRoot, undefined)
    assert.equal(saved.createdBySessionId, 'web:chat-admin')
    assert.equal(saved.workdir?.workdirId, `local-project-v1:${folder.id}`)
    assert.equal(saved.initiativeId, 'work:f901fba3-4a09-5d9e-98bb-16ab12dea65e')
    assert.match(saved.topicRequestHash ?? '', /^[a-f0-9]{64}$/)
    assert.equal((await store.getState(created.sessionId))?.topicRequestHash, saved.topicRequestHash)
    assert.equal(changes.filter(id => id === created.sessionId).length, 1)
    await assert.rejects(service.create({ ...request, focus: 'Different focus' }, 'web:chat-admin'), /requestId/)
    const restartedService = new TopicService(options)
    assert.equal((await restartedService.create(request, 'web:chat-admin')).initialMessageStatus, 'not_replayed')
    assert.equal(deliveries.length, 1)
    assert.equal(builds, 2)
    assert.deepEqual(validated, [{ model: 'synthetic', reasoningEffort: 'high' }])
    assert.deepEqual(saved.config, { model: 'synthetic', reasoningEffort: 'high' })
    assert.deepEqual((await store.getState(created.sessionId))?.config, saved.config)
    for (const change of [{ model: 'different' }, { effort: 'low' }]) {
      await assert.rejects(service.create({ ...request, ...change }, 'web:chat-admin'), /requestId/)
    }
    await assert.rejects(service.create({ topic: 'Bad model', model: 'unsupported' }), /Unsupported model/)
    for (const fields of [{ model: '' }, { effort: 'invalid' }]) {
      await assert.rejects(service.create({ topic: 'Invalid inference', ...fields }))
    }
    assert.equal(builds, 2)

    const plain = await service.create({ topic: 'Discussion' })
    assert.equal(states.get(plain.sessionId)?.config, undefined)
    assert.equal(states.get(plain.sessionId)?.topic, 'Discussion')
    assert.equal(states.get(plain.sessionId)?.sessionKind, undefined)
    await assert.rejects(service.create({ topic: 'No duplicate goal', goal: 'Not a metadata field' }))
    assert.equal(states.get(plain.sessionId)?.folderId, undefined)
    const worker: SessionState = { sessionId: 'task:worker', projectId: 'p', segmentIndex: 0, mode: 'task' }
    states.set(worker.sessionId, worker)
    assert.throws(() => service.assertActor('q', plain.sessionId), /owning Project/)
    assert.throws(() => service.assertActor('p', 'foreign:session'), /does not belong/)
    await assert.rejects(service.create(request, worker.sessionId), /Temporary tasks/)
    await assert.rejects(service.create({ ...request, agentType: 'missing' }), /Unknown agent/)
    await assert.rejects(service.create({ ...request, requestId: randomUUID(), folderId: randomUUID() }), /workspace|folder/i)
    const matches = await service.search({ query: 'MCP skill' })
    assert.equal(matches.totalMatches, 1)
    assert.equal(matches.sessions[0].sessionId, created.sessionId)
    const page = await service.search({ limit: 1 })
    assert.equal(page.hasMore, true)
    assert.equal(page.nextOffset, 1)
    assert.equal((await service.search({ offset: 1 })).sessions.length, 2)
    const legacy: SessionState = { sessionId: 'web:legacy', projectId: 'p', segmentIndex: 0, mode: 'session' }
    states.set(legacy.sessionId, legacy)
    const legacyMatches = await service.search({ query: 'release readiness' })
    assert.equal(legacyMatches.sessions[0].sessionId, legacy.sessionId)
    assert.equal(legacyMatches.sessions[0].metadataSource, 'first_message')
    assert(!(await service.search()).sessions.some(topic => topic.sessionId === worker.sessionId))
    await assert.rejects(service.search({ limit: 21 }))
    await assert.rejects(service.search({ offset: -1 }))

    await assert.rejects(service.update({ sessionId: created.sessionId, topic: 'Hijack' }, plain.sessionId), /Only this session/)
    await service.update({ sessionId: created.sessionId, topic: 'MCP session', focus: request.focus }, created.sessionId)
    assert.equal(states.get(created.sessionId)?.topic, 'MCP session')

    const tools = new SessionTools(new Tools(home), home)
    const context: ExecutionContext = {
      projectId: 'p', sessionId: 'web:chat-admin', physicalSessionId: 'fixture',
      channel: 'web', chatId: 'chat-admin', senderId: 'user', messageId: 'm',
      tools, signal: new AbortController().signal,
    }
    const vfs = new VirtualFs()
    const handlers = createSessionsHandler({
      getSessionState: sessions.getSessionState,
      listSessions: () => [],
      getHistory: async () => ({ messages: [], total: 0 }),
    }, () => service)
    vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
    const search = new SearchTool(home, undefined, vfs)
    assert.match(await search.execute({ handler: 'grep', path: 'v:sessions', query: 'MCP' }, context), new RegExp(`${created.sessionId}/brief`))
    assert.equal(JSON.parse((await vfs.resolve(`v:sessions/${created.sessionId}/brief`, context))!).conversationUrl, created.conversationUrl)
    await assert.rejects(search.execute({ handler: 'glob', path: 'v:sessions', query: '**' }, { ...context, projectId: 'other' }), /Project/)
    const remoteContext = { ...context, sessionId: worker.sessionId, remoteWorkdir: {
      nodeId: 'remote', workdirId: 'opaque', get executor(): never { throw new Error('Must not access remote executor') },
    } }
    assert.match(await search.execute({ handler: 'grep', path: 'v:sessions', query: 'MCP' }, remoteContext), /\/brief/)
    const describedPath = join(folderPath, 'described-folder')
    await mkdir(describedPath)
    const registered = await service.registerFolder(describedPath, context.signal, 'Tool registration metadata')
    assert.equal(registered.folder.description, 'Tool registration metadata')
    await assert.rejects(service.registerFolder(describedPath, context.signal, 42 as never), /description must be a string/)
    await assert.rejects(service.create({ topic: 'x', goal: 'y', scope: 'z', projectId: 'other' }, context.sessionId))

    const app = new Hono()
    topicsPlugin(service, req => req.headers.get('authorization') === 'fixture')(app)
    assert.equal((await app.request('/api/sessions/discover')).status, 401)
    const headers = { authorization: 'fixture', 'content-type': 'application/json' }
    assert.equal((await app.request('/api/sessions/discover?limit=NaN', { headers })).status, 400)
    assert.equal((await app.request('/api/sessions', { method: 'POST', headers, body: '{"projectId":"other"}' })).status, 400)
    assert.equal((await app.request('/api/sessions', { method: 'POST', headers, body: '{' })).status, 400)
    const trustedRequest = new Request('http://127.0.0.1/api/sessions', {
      method: 'POST', headers, body: '{"projectId":"other"}',
    })
    const trustedApp = new Hono()
    topicsPlugin(service, req => req === trustedRequest)(trustedApp)
    assert.equal((await trustedApp.request(trustedRequest)).status, 400,
      'Authorize the trusted request before the body limiter can clone it')
    const list = await app.request('/api/sessions/discover?query=MCP', { headers })
    assert.equal((await list.json()).totalMatches, 1)

    let webDefault = 'general-v2'
    const versioned = new TopicService({ ...options, defaultWebAgentType: () => webDefault,
      resolveAgent: name => name === 'general-v2' ? { defaultMode: 'session' } : options.resolveAgent(name),
    })
    const newWebRequest = { requestId: randomUUID(), topic: 'Versioned Web topic' }
    const implicit = await versioned.create(newWebRequest)
    const explicit = await versioned.create({ topic: 'Explicit General', agentType: 'general' })
    assert.equal((await store.getState(implicit.sessionId))?.agentType, 'general-v2')
    assert.equal((await store.getState(explicit.sessionId))?.agentType, 'general')
    webDefault = 'general'
    assert.equal((await versioned.create(newWebRequest)).sessionId, implicit.sessionId)
    assert.equal((await store.getState(implicit.sessionId))?.agentType, 'general-v2')
    assert.equal(implicit.sessionId, `web:chat-${newWebRequest.requestId}`)
    assert.match(explicit.sessionId, /^web:chat-[a-z0-9]{12}$/)
    const shortRequest = { topic: 'Next versioned Web topic', requestId: 'a7kf3mx9q2wb' }
    const next = await versioned.create(shortRequest)
    assert.equal(next.sessionId, 'web:chat-a7kf3mx9q2wb')
    assert.equal((await versioned.create(shortRequest)).sessionId, next.sessionId)
    assert.equal((await store.getState(next.sessionId))?.agentType, 'general')


    const bus = new Bus()
    t.after(() => bus.stopAll())
    const base = new Tools(home)
    base.register(new SearchTool(home, undefined, vfs))
    base.register(new MessageTool(bus, () => true, () => undefined, () => [], sessions.deliver,
      (from, to) => states.has(from) && states.has(to)))
    const adminTools = new SessionTools(base, home, ['search', 'message'])
    let turn = 0
    let routedSessionId = ''
    const provider: LLMProvider = {
      name: 'synthetic', listModels: () => ['synthetic'],
      async chat(messages, definitions) {
        assert(!definitions.some(tool => ['invoke_tool', 'exec', 'write', 'delegate', 'session_create'].includes(tool.function.name)))
        turn++
        const lastResult = messages.filter(message => message.role === 'tool').at(-1)
        if (turn === 1) return {
          content: '', finishReason: 'tool_calls',
          toolCalls: [{ id: 'find-topic', name: 'search', arguments: { handler: 'grep', path: 'v:sessions', query: 'LLM routing' } }],
        }
        assert(lastResult)
        if (turn === 2) {
          assert.equal(String(lastResult.content), 'No matches found')
          const receipt = await service.create({ topic: 'LLM routing', focus: 'Routing investigation',
            folderId: folder.id, initialMessage: 'Investigate the routing contract and report here.',
          }, 'web:chat-admin')
          routedSessionId = receipt.sessionId
          assert.equal(receipt.initialMessageStatus, 'accepted')
          assert.equal(states.get(routedSessionId)?.parentSessionId, null)
          return {
            content: '', finishReason: 'tool_calls',
            toolCalls: [{ id: 'context-message', name: 'message', arguments: {
              sessionId: routedSessionId, intent: 'question', content: 'Confirm your boundary before changing shared files.',
            } }],
          }
        }
        assert.match(String(lastResult.content), /admission only/)
        return { content: `Continue in ${routedSessionId}`, finishReason: 'stop', toolCalls: [] }
      },
    }
    const adminState = states.get('web:chat-admin')
    assert(adminState)
    const loop = new WebContractSession(home, adminState.sessionId, adminState, [], provider, adminTools, bus, store)
    await store.createSessionLog(loop.physicalSessionId, [])
    assert.equal(await loop.run({ ...context, tools: adminTools, physicalSessionId: loop.physicalSessionId }), `Continue in ${routedSessionId}`)
    assert.equal(turn, 3)
    assert.equal(deliveries.filter(delivery => delivery.sessionId === routedSessionId).length, 2)
    const records = []
    for await (const record of store.readSessionLog(loop.physicalSessionId)) records.push(record)
    assert.match(JSON.stringify(records), /find-topic/)
    assert.doesNotMatch(JSON.stringify(records), /session_create/)
    assert.match(JSON.stringify(records), /context-message/)
    assert.match(JSON.stringify(records), /admission only/)
    adminTools.resetDynamic()

    const deliveryCount = deliveries.length
    failDelivery = true
    const failing = { ...request, requestId: randomUUID() }
    await assert.rejects(service.create(failing, 'web:chat-admin'), /was created.*not confirmed accepted/)
    failDelivery = false
    assert.equal((await service.create(failing, 'web:chat-admin')).initialMessageStatus, 'not_replayed')
    assert.equal(deliveries.length, deliveryCount)

    const selectorRequest = { requestId: randomUUID(), topic: 'Persisted selector', folderId: 'code', initialMessage: 'One kickoff' }
    const selected = await service.create(selectorRequest, 'web:chat-admin')
    const persisted = await store.getState(selected.sessionId)
    assert(persisted)
    assert.equal(persisted.folderId, folder.id)
    states.set(selected.sessionId, persisted)
    const retryWithoutRegistry = new TopicService({ ...options, folders: {
      ...options.folders,
      register: options.folders.register.bind(options.folders),
      acquireAccess: options.folders.acquireAccess.bind(options.folders),
      list: () => { throw new Error('Retries must not re-resolve selectors') },
      requireAvailable: async () => { throw new Error('Retries must not retarget folders') },
    } })
    const selectedDeliveryCount = deliveries.length
    assert.equal((await retryWithoutRegistry.create(selectorRequest, 'web:chat-admin')).initialMessageStatus, 'not_replayed')
    assert.equal(deliveries.length, selectedDeliveryCount)
    const modelOnly = await service.create({ topic: 'Model only', model: 'synthetic' })
    assert.deepEqual(states.get(modelOnly.sessionId)?.config, { model: 'synthetic' })
    const effortOnlyService = new TopicService({ ...options, resolveAgent: () => ({ defaultMode: 'session', model: 'agent-model', reasoningEffort: 'medium' }) })
    const effortOnly = await effortOnlyService.create({ topic: 'Effort only', effort: 'low' })
    assert.deepEqual(validated.at(-1), { model: 'agent-model', reasoningEffort: 'low' })
    assert.deepEqual(states.get(effortOnly.sessionId)?.config, { reasoningEffort: 'low' })
  })
}

test('TopicService resolves Project selectors across nodes without fallback and pins exact retries', async () => {
  const local: FolderRecord = { id: randomUUID(), name: 'Code', path: '/synthetic/local', createdAt: new Date().toISOString() }
  const remote: FolderRecord = {
    id: randomUUID(), name: 'Remote App', path: '/opaque/not-on-main', createdAt: local.createdAt, kind: 'remote',
    workdir: { version: 2, nodeId: 'child-a', workdirId: 'remote-capability' },
    identity: { version: 1, rootId: 'a'.repeat(64), ancestorIds: [] },
  }
  const otherRemote: FolderRecord = {
    ...remote, id: randomUUID(), name: 'Code',
    workdir: { version: 2 as const, nodeId: 'child-b', workdirId: 'other-capability' },
  }
  let records: FolderRecord[] = [local, remote]
  const states = new Map<string, SessionState>([['web:actor', {
    sessionId: 'web:actor', segmentIndex: 0, projectId: 'p', mode: 'session',
    workdir: { version: 2, nodeId: 'caller-node', workdirId: 'caller-cap' },
  }]])
  let offline = false
  let builds = 0
  let deliveries = 0
  let lookups = 0
  const options: TopicServiceOptions = {
    projectId: 'p', listStates: async () => [...states.values()], resolveAgent: () => ({ defaultMode: 'session' }), changed() {},
    folders: {
      list: () => records,
      acquireAccess: () => () => {},
      register: async () => { throw new Error('Not used') },
      requireSelectionAvailable: async (id, signal) => options.folders.requireAvailable(id, signal),
      requireAvailable: async id => {
        lookups++
        if (offline) throw new Error('node-offline')
        const folder = records.find(record => record.id === id)
        assert(folder)
        return folder
      },
    },
    sessions: {
      async validateExecutionInference() {},
      getSessionState: id => states.get(id) ?? null,
      assertFolderAccess: id => { assert(states.has(id)) },
      assertInitiativeAccess() {},
      updateConversationMetadata: async () => {},
      buildSession: async (id, _parent, fields) => {
        builds++
        states.set(id, { sessionId: id, segmentIndex: 0, projectId: 'p', ...fields })
      },
      deliver: async (sessionId, input) => { deliveries++; return { status: 'accepted', sessionId, inputId: input.id } },
    },
  }
  const service = new TopicService(options)
  const context = {
    projectId: 'p', sessionId: 'web:actor', signal: new AbortController().signal,
    remoteWorkdir: { nodeId: 'caller-node', workdirId: 'caller-cap' },
  } as ExecutionContext
  const create = async (folderId?: string) => {
    const result = await service.create({ topic: 'Selector', ...(folderId ? { folderId } : {}) }, context.sessionId)
    return states.get(result.sessionId)!
  }
  for (const selector of ['code', folderIdentifier(local.id, local.name), local.id]) {
    const state = await create(selector)
    assert.equal(state.folderId, local.id)
    assert.equal(state.workdir?.nodeId, 'local')
    assert.equal(state.workdir?.workdirId, `local-project-v1:${local.id}`)
  }
  for (const selector of ['remote-app', folderIdentifier(remote.id, remote.name), remote.id]) {
    const state = await create(selector)
    assert.equal(state.folderId, remote.id)
    assert.deepEqual(state.workdir, remote.workdir)
  }
  const discussion = await create()
  assert.equal(discussion.folderId, undefined)
  assert.equal(discussion.workdir, undefined)

  records.push(otherRemote)
  const beforeRejected = builds
  for (const selector of ['code', 'unknown', '/opaque/not-on-main', randomUUID()]) {
    await assert.rejects(create(selector), /Unknown or ambiguous/)
  }
  offline = true
  await assert.rejects(create('remote-app'), /node-offline/)
  assert.equal(builds, beforeRejected)
  offline = false
  for (const folder of [local, otherRemote]) {
    for (const selector of [folderIdentifier(folder.id, folder.name), folder.id]) {
      const state = await create(selector)
      assert.equal(state.folderId, folder.id)
      assert.equal(state.workdir?.nodeId, folder.kind === 'remote' ? folder.workdir.nodeId : 'local')
    }
  }

  const request = { requestId: randomUUID(), topic: 'Pinned', folderId: 'remote-app', initialMessage: 'Once' }
  const [first, retry] = await Promise.all([service.create(request, 'web:actor'), service.create(request, 'web:actor')])
  assert.equal(first.sessionId, retry.sessionId)
  assert.equal(retry.initialMessageStatus, 'not_replayed')
  assert.equal(deliveries, 1)
  const beforeRetry = { builds, lookups }
  // The selector now names a different node. A restarted service must use the
  // persisted request hash before resolution and must never replay the kickoff.
  records = [local, { ...otherRemote, name: 'Remote App' }]
  offline = true
  const restarted = new TopicService(options)
  const persistedRetry = await restarted.create(request, 'web:actor')
  assert.equal(persistedRetry.sessionId, first.sessionId)
  assert.equal(persistedRetry.folderId, remote.id)
  assert.deepEqual(states.get(first.sessionId)?.workdir, remote.workdir)
  assert.deepEqual({ builds, lookups }, beforeRetry)
  assert.equal(deliveries, 1)
  await assert.rejects(restarted.create({ ...request, folderId: otherRemote.id }, 'web:actor'), /requestId/)
  await assert.rejects(service.create({ action: 'create', topic: 'No node override', folderId: local.id, nodeId: 'child-b' }, context.sessionId))
  assert.equal(builds, beforeRetry.builds)
})
