import { createSelfSessionHandler } from '../vfs/session.ts'
import { WriteTool } from '../tools/filesystem.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { FOLLOW_UP_SOURCE, followUpPhase } from './session-follow-up.ts'
import { Session } from './session.ts'
import { TaskTool } from '../tools/task.ts'
import { ReplyTool } from '../tools/reply.ts'
import { requireToolText } from '../tools/tool.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { channelSessionId } from '../bus/events.ts'
import type { LLMProvider, LLMResponse, ChatMessage } from '../providers/provider.ts'
import type { AgentTypesManager } from '../agent/types/manager.ts'
import type { ChannelManager } from '../channels/manager.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { Tools, SessionTools } from '../tools/registry.ts'
import { CallTool } from '../tools/call.ts'
import { SubagentTool } from '../tools/subagent.ts'
import { SessionTool } from '../tools/session.ts'
import { TopicService } from './topics.ts'
import { MessageTool } from '../tools/message.ts'
import { AskTool } from '../tools/ask.ts'
import { InvokeTool } from '../tools/invoke-tool.ts'
import { EventService } from '../events/service.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { decisionBrief } from '../testing/decision.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import type { SessionStore } from './session-store.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionMessageInput, SessionTurnFact } from './input.ts'
import { sessionsApiPlugin } from './routes.ts'
import { CallTools } from './call-tools.ts'
import { ExecTool } from '../tools/shell.ts'
import { CommandHandlerManager } from '../tools/shell-commands/command-handler.ts'
import { defaultManagedShell } from '../execution/processes/shells.ts'
import type { ManagedProcessStatus } from '../execution/processes/manager.ts'
import { managedSessionWorkdirRef, resolveSessionLocations } from './locality.ts'
import { parseSessionName } from './session-name.ts'
import { physicalSessionId } from './session-identity.ts'
import { InitiativeStore } from '../initiatives/store.ts'
import { WorkAlignment } from './work-alignment.ts'

const llm = { model: 'fixture', contextWindow: 128_000, temperature: 0 }
const question = { kind: 'decision', question: 'Choose a path', options: ['A', 'B', 'C'], default_option: 'A', brief: decisionBrief }
const done = (content = 'Final'): LLMResponse => ({ content, toolCalls: [] })
const invoke = (name: string, args: Record<string, unknown>, id: string = crypto.randomUUID()): LLMResponse =>
  ({ content: '', toolCalls: [{ name, arguments: args, id }] })
const input = (content: string, policy: SessionMessageInput['policy'] = 'queue'): SessionMessageInput => ({
  kind: 'message', id: crypto.randomUUID(), timestamp: new Date().toISOString(), content, policy,
  source: { kind: 'event', eventId: crypto.randomUUID(), type: 'fixture', source: 'fixture' },
})

async function waitFor(check: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout
  while (!check()) { assert.ok(Date.now() < end, 'Execution fixture timed out'); await delay(2) }
}

function fixture(workspace: string, store: SessionStore, settings: {
  agentVersionDefaults?: () => Record<string, string>; managedReview?: boolean; ignoreAbort?: boolean; sleepMs?: number; projectId?:string; hasInitiative?: (id: string) => boolean
  listBackgroundTasks?: (id: string) => Array<{ kind: 'process'; status: 'running' | 'completed' }>
} = {}) {
  const requests: Array<{
    sessionId: string; messages: ChatMessage[]; names: string[]; signal: AbortSignal; model?: string; effort?: string; maxTokens?: number; settled: boolean
    resolve: (response: LLMResponse) => void; reject: (error: Error) => void
  }> = []
  const provider: LLMProvider = {
    name: 'fixture', listModels: () => ['fixture', 'override'],
    async chat(messages, definitions, options) {
      const pending = Promise.withResolvers<LLMResponse>()
      const signal = options!.signal!
      const request = {
        // Fixture identity precedes any per-inference runtime guidance.
        sessionId: JSON.parse(String(messages[0]!.content).split('\n', 1)[0]).sessionId as string,
        messages: structuredClone(messages), names: definitions.map(def => def.function.name),
        signal, model: options?.model, effort: options?.reasoningEffort, maxTokens: options?.maxTokens, settled: false,
        resolve: (response: LLMResponse) => { request.settled = true; pending.resolve(response) },
        reject: (error: Error) => { request.settled = true; pending.reject(error) },
      }
      const abort = () => { if (!settings.ignoreAbort) request.reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      requests.push(request)
      try { signal.throwIfAborted(); return await pending.promise }
      finally { request.settled = true; signal.removeEventListener('abort', abort) }
    },
  }
  const bus = new Bus()
  const facts: SessionTurnFact[] = []
  const reports: Array<Parameters<EventService['emit']>[0]> = []
  bus.on('session.turn.finished', fact => { facts.push(fact) })
  const tools = new Tools(workspace)
  const agentTypes = {
    resolve: (name: string) => ({
      name, description: '', prompt: '', source: 'builtin',
      root: name === 'sub',
      ...(['reflector', 'encapsulator', 'soul-reflector'].includes(name) ? { allowedTools: ['search', 'learning_result', ...(name === 'encapsulator' ? ['learned_skill'] : name === 'reflector' ? ['learning_memory', 'log', 'read'] : [])] } : {}),
      defaultMode: name === 'leaf' ? 'call' : name === 'verify' ? 'task' : 'session',
      ...(name === 'limited' ? { allowedTools: ['subagent', 'ask', 'reply', 'message', 'read'] } : {}),
    }),
    allNames: () => ['general', 'sub', 'limited', 'verify'],
  } as unknown as AgentTypesManager
  const events: EventService = new EventService(workspace, bus, (id, value) => sessions.deliver(id, value))
  const emit = events.emit.bind(events)
  events.emit = async value => { reports.push(value); await emit(value) }
  const sessions: SessionManager = new SessionManager({
    workspace, store, provider, bus, tools, agentTypes, events, projectId:settings.projectId,
    backgroundTasks: { listTasks: settings.listBackgroundTasks ?? (() => []) },
    handoffManager: { shouldHandoff: () => false, getContextPolicy: () => undefined },
    context: {
      buildSystemPrompt: async (ctx: any) => JSON.stringify({ sessionId: ctx.sessionId, mode: ctx.mode, role: ctx.agent.name }),
      buildSystemPromptDetails: async (ctx: any) => {
        const systemPrompt = JSON.stringify({ sessionId: ctx.sessionId, mode: ctx.mode, role: ctx.agent.name })
        return { systemPrompt, sections: [{ name: 'fixture', content: systemPrompt, characters: systemPrompt.length }] }
      },
    },
    getLlmRuntimeConfig: () => llm,
    getAgentVersionDefaults: settings.agentVersionDefaults,
    hasInitiative: settings.hasInitiative,
    ...(settings.sleepMs ? { sleep: { inactivityMs: settings.sleepMs } } : {}),
  } as unknown as SessionManagerDeps)
  // Older lifecycle fixtures intentionally exercise persisted manual-review compatibility.
  if (!settings.managedReview) sessions.configureTaskReview = async () => {}
  const subagent = new SubagentTool(bus, sessions, agentTypes, { createThread: async () => null } as unknown as ChannelManager)
  tools.register(subagent)
  const callTool = new CallTool(subagent)
  tools.register(callTool)
  tools.register(new TaskTool(sessions))
  tools.register(new AskTool(sessions.yields, sessions.inputs))
  tools.register(new ReplyTool(sessions.yields, sessions.inputs))
  tools.register(new InvokeTool())
  tools.register(new MessageTool(bus, id => sessions.canReceiveSessionMessage(id),
    id => sessions.getSessionState(id)?.parent, id => sessions.getSessionState(id)?.children,
    (id, value) => sessions.deliver(id, value), (source, target) => sessions.canSendSessionMessage(source, target)))
  for (const name of ['read', 'dangerous', 'exec', 'cron', 'event_subscribe', 'continuation', 'cancel']) tools.register({
    name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => name,
  })
  async function next(id: string, timeout?: number) {
    await waitFor(() => requests.some(request => request.sessionId === id && !request.settled), timeout)
    return requests.find(request => request.sessionId === id && !request.settled)!
  }
  async function spawn() {
    await sessions.deliver('web:root', input('Parent-only history sentinel'))
    ;(await next('web:root')).resolve(invoke('subagent', {
      description: 'Independent work', mode: 'task', agent_type: 'limited', task: 'Fresh task',
    }, 'task-1'))
    const parent = await next('web:root')
    const receipt = JSON.parse(String(parent.messages.find(message => message.tool_call_id === 'task-1')!.content))
    assert.equal(receipt.executionId, receipt.sessionId)
    assert.equal(Object.hasOwn(receipt, 'result'), false)
    return { child: receipt.sessionId as string, parent }
  }
  return { sessions, requests, reports, facts, subagent, callTool, tools, bus, next, spawn }
}

function sourceContext(workspace: string, f: ReturnType<typeof fixture>): ExecutionContext {
  return {
    sessionId: 'web:root', physicalSessionId: 'web_root-0', channel: 'web', chatId: 'root',
    senderId: 'fixture', messageId: crypto.randomUUID(), signal: new AbortController().signal,
    tools: new SessionTools(f.tools, workspace),
  }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: new Web sessions use General regardless of old role defaults; historical forks keep their role ID`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      let defaults: Record<string, string> = {}
      const f = fixture(workspace, store, { agentVersionDefaults: () => defaults })
      try {
        await store.saveState('web:historical', { sessionId: 'web:historical', segmentIndex: 0 })
        await store.saveState('web:historical-v2', { sessionId: 'web:historical-v2', segmentIndex: 0, agentType: 'general-v2', mode: 'session' })
        await f.sessions.start()
        await f.sessions.prepareCommandSession('web:historical')
        await f.sessions.prepareCommandSession('web:implicit')
        await f.sessions.buildSession('web:explicit', undefined, { agentType: 'general' })
        await f.sessions.buildSession('cron:automation', undefined, { agentType: 'general' })
        await f.sessions.prepareCommandSession('discord:historical-default')
        assert.equal((await store.getState('web:implicit'))?.agentType, 'general')
        assert.equal((await store.getState('web:historical'))?.agentType, undefined)
        assert.equal((await store.getState('web:explicit'))?.agentType, 'general')
        assert.equal((await store.getState('cron:automation'))?.agentType, 'general')
        assert.equal((await store.getState('discord:historical-default'))?.agentType, undefined)
        defaults = { general: 'v2' }
        await f.sessions.buildSession('web:new', undefined, { config: { model: 'override' } })
        await f.sessions.buildSession('web:fork', { id: 'web:implicit' }, { parentSessionId: null })
        await f.sessions.prepareCommandSession('web:implicit')
        assert.equal((await store.getState('web:new'))?.agentType, 'general')
        assert.equal((await store.getState('web:new'))?.config?.model, 'override')
        assert.equal((await store.getState('web:implicit'))?.agentType, 'general')
        assert.equal((await store.getState('web:fork'))?.agentType, 'general')
        await f.sessions.buildSession('web:historical-fork', { id: 'web:historical-v2' }, { parentSessionId: null })
        assert.equal((await store.getState('web:historical-fork'))?.agentType, 'general-v2')
        await assert.rejects(f.sessions.buildSession('web:new-v2-role', undefined, { agentType: 'general-v2' }), /retired for new runs/)
      } finally { await f.sessions.stop(); await store.close?.() }
    })
  })

  test(`${Store.name}: specialist delegation pins the resolved default and supports an exact version`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root', undefined, { agentType: 'general' })
        let exploreDefault = 'explore-v2'
        // Synthetic future version: the production catalog still ships only Explore V1.
        t.mock.method(f.sessions, 'defaultBuiltinAgentType', (role: string) => role === 'explore' ? exploreDefault : role)
        const expected = ['explore-v2', 'explore', 'explore']
        const ids: string[] = []
        for (const [index, agent_type] of ['explore', 'explore@v1', 'explore'].entries()) {
          if (index === 2) exploreDefault = 'explore'
          const pending = f.subagent.execute({ description: 'Explore', task: 'Explore a fixture', mode: 'task', agent_type }, sourceContext(workspace, f))
          await waitFor(() => f.requests.some(request => !request.settled && request.sessionId !== 'web:root' && !ids.includes(request.sessionId)))
          const request = f.requests.find(request => !request.settled && request.sessionId !== 'web:root' && !ids.includes(request.sessionId))!
          ids.push(request.sessionId)
          try { assert.equal((await store.getState(request.sessionId))?.agentType, expected[index]); assert.equal(request.model, 'fixture') }
          finally { request.resolve(done()); await pending }
          assert.deepEqual((await store.getState(request.sessionId))?.executionInference, { model: 'fixture' })
        }
        assert.equal((await store.getState(ids[0]))?.agentType, 'explore-v2')
      } finally { await f.sessions.stop(); await store.close?.() }
    })
  })

  test(`${Store.name}: task overrides and inherited call inference reach the provider; retired observer cannot start or restore`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        for (const mode of ['task', 'call'] as const) {
          const context = { ...sourceContext(workspace, f), model: 'override', reasoningEffort: 'high' as const }
          const pending = f.subagent.execute({ description: 'Inference', task: 'Bounded work', mode,
            ...(mode === 'task' ? { model: 'override', effort: 'high' } : {}),
          }, context)
          await waitFor(() => f.requests.some(request => !request.settled && request.sessionId !== 'web:root'))
          const request = f.requests.find(request => !request.settled && request.sessionId !== 'web:root')!
          assert.equal(request.model, 'override')
          assert.equal(request.effort, 'high')
          assert.equal((await store.getState(request.sessionId))?.config?.reasoningEffort, 'high')
          const expected = { model: request.model, reasoningEffort: request.effort }
          assert.deepEqual((await store.getState(request.sessionId))?.executionInference, expected)
          request.resolve(done())
          await pending
          await waitFor(() => f.sessions.getSessionState(request.sessionId)?.executionStatus === 'completed')
          const app = new Hono()
          sessionsApiPlugin(f.sessions)(app)
          for (const endpoint of ['graph', 'summary']) {
            const response = await app.request(`/api/sessions/${endpoint}`)
            assert.equal(response.status, 200)
            const row = (await response.json()).sessions.find((entry: { sessionId: string }) => entry.sessionId === request.sessionId)
            assert.deepEqual(row?.executionInference, expected)
          }
        }
        // A direct backend caller cannot smuggle inference through the child prototype.
        await f.sessions.buildSession('virtual:direct-call', undefined, {
          mode: 'call', parentSessionId: 'web:root',
          config: { model: 'injected', reasoningEffort: 'low' },
        })
        const direct = f.sessions.startCall('virtual:direct-call', 'Direct bounded work', {
          ...sourceContext(workspace, f), model: 'override', reasoningEffort: 'high',
        })
        const directRequest = await f.next('virtual:direct-call')
        assert.equal(directRequest.model, 'override')
        assert.equal(directRequest.effort, 'high')
        assert.equal((await store.getState('virtual:direct-call'))?.config?.model, 'override')
        assert.equal((await store.getState('virtual:direct-call'))?.config?.reasoningEffort, 'high')
        directRequest.resolve(done())
        await direct
        await assert.rejects(f.sessions.startSession({ agentType: 'work-observer', mode: 'task', channel: 'work-observer', task: 'Retired' }), /retired/)
        await assert.rejects(f.sessions.buildSession('work-observer:legacy', undefined, { agentType: 'work-observer' }), /retired/)

      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: startup does not read terminal one-shot histories or rewrite unchanged state`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        for (const [index, status] of (['completed', 'cancelled', 'failed'] as const).entries()) {
          const sessionId = `terminal-${index}`
          await store.saveState(sessionId, {
            sessionId, segmentIndex: 0, mode: 'task', executionId: sessionId,
            executionStatus: status,
            automationVersion: 1, completionReported: index === 0 ? true : undefined,
            lastActivityAt: '2026-01-01T00:00:00Z',
          })
          await store.appendMessages(physicalSessionId({ sessionId, segmentIndex: 0 }), [{
            role: 'assistant', content: 'Large archived output must not be scanned', timestamp: '2026-01-01T00:00:00Z',
          }])
        }
        const reads = t.mock.method(store, 'readSessionLog')
        const writes = t.mock.method(store, 'saveState')
        await f.sessions.start()
        assert.equal(reads.mock.callCount(), 0)
        assert.equal(writes.mock.callCount(), 0)
        for (let index = 0; index < 3; index++) {
          await assert.rejects(f.sessions.deliver(`terminal-${index}`, input('Do not restart')), /closed|accept|one|terminal|completed/i)
        }
        assert.equal(f.requests.length, 0)
        await f.sessions.stop()
        await f.sessions.start()
        assert.equal(reads.mock.callCount(), 0)
        assert.equal(writes.mock.callCount(), 0)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: startup still infers legacy task status and persists it only once`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await store.saveState('legacy', {
          sessionId: 'legacy', segmentIndex: 0, agentType: 'verify', completionReported: true,
        })
        await store.appendMessages(physicalSessionId({ sessionId: 'legacy', segmentIndex: 0 }), [
          { role: 'user', content: 'Old task', timestamp: '2026-01-01T00:00:00Z' },
          { role: 'assistant', content: 'Old result', timestamp: '2026-01-01T00:00:01Z' },
        ])
        await f.sessions.start()
        assert.equal((await store.getState('legacy'))?.executionStatus, 'completed')
        await f.sessions.stop()
        const reads = t.mock.method(store, 'readSessionLog')
        const writes = t.mock.method(store, 'saveState')
        await f.sessions.start()
        assert.equal(reads.mock.callCount(), 0)
        assert.equal(writes.mock.callCount(), 0)
        await assert.rejects(f.sessions.deliver('legacy', input('Do not restart')), /closed|accept|one|terminal|completed/i)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: QQ and Discord hide ask in live and inactive sessions and reject stale calls without waiting`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        for (const channel of ['qq', 'discord', 'web', 'feishu']) {
          const preview = await f.sessions.getContext({ channel, agentType: 'limited', preview: true })
          assert.equal(preview.tools.some(tool => tool.name === 'ask'), channel !== 'qq' && channel !== 'discord')
          for (const id of [`${channel}:test`, channelSessionId({ projectId: 'fixture', botInstanceId: 'bot',
            platform: channel, conversationId: 'test' })]) {
            const denied = channel === 'qq' || channel === 'discord'
            await f.sessions.buildSession(id, undefined, { mode: 'session', agentType: 'limited' })
            assert.equal(f.sessions.getToolDefinitions(id).some(tool => tool.name === 'ask'), !denied)
            assert.equal(f.sessions.getToolDefinitions(id, { allowedTools: ['ask'] }).some(tool => tool.name === 'ask'), !denied)
            await f.sessions.deliver(id, input('Please clarify'))
            const request = await f.next(id)
            assert.equal(request.names.includes('ask'), !denied)
            if (denied) {
              request.resolve(invoke('ask', { kind: 'input', question: 'Which channel?' }, 'stale-ask'))
              const retry = await f.next(id)
              assert.match(JSON.stringify(retry.messages), /ask tool is unavailable/)
              assert.equal(f.sessions.inputs.get(id), null)
              assert.equal(f.sessions.yields.get(id), null)
              retry.resolve(done('Which channel should I use?'))
            } else request.resolve(done())
            await waitFor(() => f.facts.some(fact => fact.sessionId === id))
          }
        }
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: concurrent explicit and implicit creation cannot replace admitted state or history`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        for (const id of ['web:race', 'web:chat-admin']) {
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const originalCreate = store.createSessionLog.bind(store)
          let creates = 0
          store.createSessionLog = async (physicalId, events) => {
            creates++
            entered.resolve()
            await release.promise
            await originalCreate(physicalId, events)
          }
          const fields = {
            mode: 'session' as const,
            sessionKind: 'topic' as const,
            agentType: 'general',
            topic: 'Original brief',
          }
          const creation = f.sessions.buildSession(id, undefined, fields)
          await entered.promise
          const duplicate = assert.rejects(f.sessions.buildSession(id, undefined, {
            ...fields, topic: 'Conflicting brief',
          }), /existing session/)
          const implicit = f.sessions.deliver(id, input('Admitted user message'))
          await delay(1)
          try {
            assert.equal(creates, 1)
            assert.equal(f.sessions.getSessionState(id), null)
          } finally { release.resolve() }
          await Promise.all([creation, duplicate, implicit])
          assert.equal(creates, 1)
          store.createSessionLog = originalCreate
          assert.equal((await store.getState(id))?.topic, 'Original brief')
          const request = await f.next(id)
          request.resolve(done('Preserved reply'))
          await waitFor(() => f.facts.some(fact => fact.sessionId === id))
          const history = await f.sessions.getHistory(id)
          await assert.rejects(f.sessions.buildSession(id, undefined, fields), /existing session/)
          assert.deepEqual(await f.sessions.getHistory(id), history)
        }
        const save = store.saveState.bind(store)
        store.saveState = async (id, state) => {
          if (id === 'web:failed-create') throw new Error('Synthetic write failure')
          await save(id, state)
        }
        await assert.rejects(f.sessions.buildSession('web:failed-create'), /Synthetic write failure/)
        assert.equal(f.sessions.getSessionState('web:failed-create'), null)
        store.saveState = save
        await f.sessions.buildSession('web:failed-create')
        assert.equal(f.sessions.getSessionState('web:failed-create')?.mode, 'session')
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })


  test(`${Store.name}: fresh task identity is parent-owned; reviewable self completion denied and legacy completion persists`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { projectId: 'p' })
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('virtual:task', undefined, {
          mode: 'task', parentSessionId: 'web:root', name: 'Parent title', description: 'Parent purpose',
        })
        for (const patch of [{ topic: 'Child topic' }, { completed: true, topic: 'Mixed' }]) {
          await assert.rejects(f.sessions.updateSelfMetadata('virtual:task', patch), /parent-owned/)
        }
        await assert.rejects(f.sessions.updateSelfMetadata('virtual:task', { description: 'Child purpose' }), /Unknown/)
        await f.sessions.updateSelfMetadata('virtual:task', { focus: 'Checking regression' })
        await assert.rejects(f.sessions.updateConversationMetadata('virtual:task', { topic: 'Legacy bypass' }), /ordinary/)
        const metadataService = new TopicService({
          projectId: 'p', sessions: f.sessions, folders: {} as never, listStates: async () => [],
          resolveAgent: () => undefined, changed: () => {},
        })
        const sessionTool = new SessionTool(metadataService)
        const self = createSelfSessionHandler(f.sessions, () => metadataService)
        const writeSelf = async (patch: unknown) => self.write('self.json', { content: JSON.stringify(patch) }, context)
        const context = { sessionId: 'virtual:task', projectId: 'p', signal: new AbortController().signal } as ExecutionContext
        await assert.rejects(writeSelf({ topic: 'Bypass' }), /parent-owned/)
        await assert.rejects(writeSelf({ topic: {} }), /Topic must be text/)
        await assert.rejects(sessionTool.execute({ action: 'update', sessionId: 'virtual:task', title: 'Bypass' }, context), /Temporary/)
        await assert.rejects(writeSelf({ sessionId: 'web:root', completed: true }), /Unknown/)
        await assert.rejects(writeSelf({ completed: true }), /review submission/)
        const unchanged = await self.read('self.json', context)
        await self.write('self.json', { content: unchanged }, context)
        assert.equal(f.sessions.getSessionState('virtual:task')?.completed ?? false, false)
        // Records without the new metadata retain their legacy one-shot contract.
        delete f.sessions.getSessionState('virtual:task')!.task
        const receipt = JSON.parse(await writeSelf({ completed: true }))
        assert.equal(receipt.topic, 'Parent title')
        assert.equal(receipt.focus, 'Checking regression')
        assert.equal(f.sessions.getSessionState('virtual:task')?.completed, true)
        await writeSelf({ completed: false })
        const saved = (await store.getState('virtual:task'))!
        assert.equal(saved.name, 'Parent title')
        assert.equal(saved.description, 'Parent purpose')
        assert.equal(saved.completed, false)
        assert.equal(saved.topic, undefined)
        await f.sessions.buildSession('virtual:legacy', undefined, {
          mode: 'task', parentSessionId: 'web:root', description: 'Legacy purpose',
        })
        assert.equal(f.sessions.getSessionState('virtual:legacy')?.name, 'Legacy purpose')
        await f.sessions.buildSession('virtual:call', undefined, { mode: 'call', parentSessionId: 'web:root', description: 'Call purpose' })
        assert.equal(f.sessions.getSessionState('virtual:call')?.name, undefined)
        await assert.rejects(f.sessions.updateSelfMetadata('virtual:call', { completed: true }), /ordinary/)
        const taskTools = new SessionTools(new Tools(workspace), workspace)
        taskTools.setExecutionScope('task', ['call'])
        assert.match(taskTools.executionDenial('session', { action: 'update_self', completed: true })!, /parent-owned/)
        for (const args of [{ action: 'update_self', topic: {} }, { action: 'update', title: 'Bypass' }, { action: 'create' }]) {
          assert.match(taskTools.executionDenial('session', args)!, /parent-owned/)
        }
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: topic metadata validates, replaces and persists`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const topic = 'Topic'
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:chat-admin', undefined, { mode: 'session', agentType: 'general', sessionKind: 'topic' })
        await f.sessions.buildSession('web:topic', undefined, {
          mode: 'session', parentSessionId: null, sessionKind: 'topic', topic, createdBySessionId: 'web:chat-admin',
          topicRequestHash: 'a'.repeat(64),
        })
        for (const invalid of [null, [], {}, ' ', 'x'.repeat(121)]) {
          assert.throws(() => parseSessionName(invalid))
        }
        await assert.rejects(f.sessions.updateConversationMetadata('web:topic', { topic: '' }))
        await assert.rejects(f.sessions.updateConversationMetadata('web:topic', { topic: 'Valid', focus: 'x'.repeat(4001) }))
        await assert.rejects(f.sessions.buildSession('web:foreign', undefined, { topic, createdBySessionId: 'web:missing' }), /project/)
        await assert.rejects(store.saveState('web:invalid', { sessionId: 'web:invalid', segmentIndex: 0, topic: '' }))
        await assert.rejects(store.saveState('web:invalid-kind', { sessionId: 'web:invalid-kind', segmentIndex: 0, sessionKind: 'unsupported' as never }), /session kind/)
        assert(!(await store.listSessions()).some(state => state.sessionId === 'web:invalid-kind'))
        const replacement = { topic: 'Replacement', focus: 'Discovery metadata, not a new goal' }
        await Promise.all([
          f.sessions.updateConversationMetadata('web:topic', { ...replacement, topic: 'Previous replacement' }),
          f.sessions.updateConversationMetadata('web:topic', replacement),
        ])
        assert.equal(f.sessions.listSessions().find(s => s.sessionId === 'web:topic')?.focus, replacement.focus)
        assert.equal((await f.sessions.getSessionDetails('web:topic'))?.focus, replacement.focus)
        assert.equal((await f.sessions.getSessionDetails('web:topic'))?.name, replacement.topic)
        assert.deepEqual((await store.listSessions()).find(s => s.sessionId === 'web:topic')?.topic, replacement.topic)
        await f.sessions.stop()
        await f.sessions.start()
        assert.deepEqual(f.sessions.getSessionState('web:topic')?.topic, replacement.topic)
        assert.equal(f.sessions.getSessionState('web:topic')?.createdBySessionId, 'web:chat-admin')
        assert.equal(f.sessions.getSessionState('web:topic')?.topicRequestHash, 'a'.repeat(64))
        assert.equal(f.sessions.getDelegationOwner('web:topic'), undefined)
        await f.sessions.deleteSession('web:chat-admin')
        assert.equal(f.sessions.getSessionState('web:topic')?.sessionKind, 'topic')
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const originalSave = store.saveState.bind(store)
        store.saveState = async (id, state) => {
          if (state.topic === 'Slow replacement') { entered.resolve(); await release.promise }
          await originalSave(id, state)
        }
        const update = f.sessions.updateConversationMetadata('web:topic', { ...replacement, topic: 'Slow replacement' })
        await entered.promise
        const deletion = f.sessions.deleteSession('web:topic')
        release.resolve()
        await Promise.all([update, deletion])
        assert.equal(await store.getState('web:topic'), null)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: legacy long-lived children become independent without moving workdir or losing fork history`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const physical = 'web_root-0'
      const records = [
        { previous_physical_id: null, timestamp: new Date().toISOString() },
        { role: 'user', content: 'Inherited history sentinel', timestamp: new Date().toISOString() },
        { role: 'assistant', content: 'Historical answer', timestamp: new Date().toISOString() },
      ]
      await store.createSessionLog(physical, records)
      await store.saveState('web:root', { sessionId: 'web:root', segmentIndex: 0, mode: 'session', children: ['web:legacy', 'web:fork', 'web:remote'] })
      await store.saveState('web:legacy', {
        sessionId: 'web:legacy', segmentIndex: 0, agentType: 'sub', parentSessionId: 'web:root',
        parent: { id: 'web:root', physicalId: physical }, reportTo: 'web:root', workspaceRoot: 'web:root',
      })
      await store.saveState('web:fork', {
        sessionId: 'web:fork', segmentIndex: 0, mode: 'session',
        parent: { id: 'web:root', physicalId: physical, index: 3 }, workspaceRoot: 'web:root',
      })
      const remote = { version: 2 as const, nodeId: 'remote', workdirId: 'opaque', displayPathSnapshot: 'C:\\never-use-on-main' }
      await store.saveState('web:remote', {
        sessionId: 'web:remote', segmentIndex: 0, mode: 'session',
        parentSessionId: 'web:root', workdir: remote, workspaceRoot: 'web:root',
      })
      try {
        await f.sessions.start()
        const legacy = f.sessions.getSessionState('web:legacy')!
        assert.equal(legacy.parentSessionId, null)
        assert.equal(legacy.createdBySessionId, 'web:root')
        assert.equal(legacy.reportTo, undefined)
        assert.deepEqual(legacy.workdir, managedSessionWorkdirRef('web:root'))
        const before = resolveSessionLocations(workspace, legacy)
        assert.equal(before.workdir.available, true)
        assert.equal(f.sessions.getDelegationOwner('web:legacy'), undefined)
        assert.deepEqual(await f.sessions.getChildren('web:root'), [])
        assert.deepEqual(f.sessions.getSessionState('web:remote')?.workdir, remote)
        assert.equal(resolveSessionLocations(workspace, f.sessions.getSessionState('web:remote')!).workdir.available, false)
        const logs = []
        for await (const record of store.readSessionLog(physical)) logs.push(record)
        assert.deepEqual(logs, records)
        assert.match(JSON.stringify((await f.sessions.getHistory('web:fork')).messages), /Inherited history sentinel/)
        await f.sessions.deliver('web:legacy', {
          ...input('Direct user conversation'),
          source: { kind: 'user', sender: { channel: 'web', chatId: 'legacy', senderId: 'user', messageId: 'user-input' } },
        })
        const pending = await f.next('web:legacy')
        assert.deepEqual(await f.sessions.deleteSession('web:root'), ['web:root'])
        assert.equal(pending.signal.aborted, false)
        assert.deepEqual(resolveSessionLocations(workspace, legacy), before)
        assert.match(JSON.stringify((await f.sessions.getHistory('web:fork')).messages), /Inherited history sentinel/)
        pending.resolve(done('Independent answer'))
        await waitFor(() => f.facts.some(fact => fact.sessionId === 'web:legacy'))
        assert.equal(f.reports.length, 0)
        await f.sessions.stop()
        const saved = await store.getState('web:legacy')
        await f.sessions.start()
        assert.deepEqual(await store.getState('web:legacy'), saved)
        assert.deepEqual(resolveSessionLocations(workspace, f.sessions.getSessionState('web:legacy')!), before)
        assert.equal(f.sessions.canReceiveSessionMessage('web:legacy'), true)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: Work delegation inherits context, validates explicit scope and survives restart`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { hasInitiative: id => ['work:1bfc5416-30b2-5627-9659-b4511d4a7f1f', 'work:05d45756-e64c-5be5-aa66-756c36b81c2e'].includes(id) })
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root', undefined, { initiativeId: 'work:1bfc5416-30b2-5627-9659-b4511d4a7f1f' })
        const context = sourceContext(workspace, f)
        const inherited = JSON.parse(await f.subagent.execute({ description: 'Inherited', mode: 'task', task: 'Work' }, context))
        assert.equal(f.sessions.getSessionState(inherited.sessionId)?.initiativeId, 'work:1bfc5416-30b2-5627-9659-b4511d4a7f1f')
        const ids: string[] = []
        for (const field of ['workRoot']) {
          const child = JSON.parse(await f.subagent.execute({
            description: 'Explicit', mode: 'task', task: 'Work', [field]: 'work:05d45756-e64c-5be5-aa66-756c36b81c2e',
          }, context))
          ids.push(child.sessionId)
          assert.equal(f.sessions.getSessionState(child.sessionId)?.initiativeId, 'work:05d45756-e64c-5be5-aa66-756c36b81c2e')
          assert.equal(f.sessions.getSessionState(child.sessionId)?.folderId, undefined)
        }
        await assert.rejects(f.subagent.execute({
          description: 'Wrong Project', mode: 'task', task: 'Work', workRoot: 'work:91a6692e-2430-5d58-ad1f-fc46b5afbcb3',
        }, context), /does not belong/)
        await assert.rejects(f.subagent.execute({
          description: 'Conflict', mode: 'task', task: 'Work', initiative_id: 'work:1bfc5416-30b2-5627-9659-b4511d4a7f1f', project_name: 'work:05d45756-e64c-5be5-aa66-756c36b81c2e',
        }, context), /Unsupported/)
        await f.sessions.stop()
        await f.sessions.start()
        assert.equal(f.sessions.getSessionState(inherited.sessionId)?.initiativeId, 'work:1bfc5416-30b2-5627-9659-b4511d4a7f1f')
        for (const id of ids) assert.equal(f.sessions.getSessionState(id)?.initiativeId, 'work:05d45756-e64c-5be5-aa66-756c36b81c2e')
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: temporary delegation schema and independent persistent topics`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await store.saveState('web:legacy', { sessionId: 'web:legacy', segmentIndex: 0, agentType: 'verify' })
        await f.sessions.start()
        assert.equal(f.sessions.getSessionState('web:legacy')?.mode, 'task')
        await f.sessions.buildSession('web:root')
        const context = sourceContext(workspace, f)
        const schema = f.sessions.getToolDefinitions('web:root').find(tool => tool.name === 'subagent')!.parameters as typeof f.subagent.parameters
        assert(!('mode' in schema.properties))
        assert.deepEqual(schema.required, ['title', 'task'])
        assert.match(await f.subagent.execute({ description: 'missing', mode: 'task' }, context), /task is required/)
        assert.match(await f.subagent.execute({ description: 'invalid', mode: 'unsupported', task: 'x' }, context), /mode must be task or call/)
        assert.match(await f.subagent.execute({ description: 'Reusable verifier', agent_type: 'verify', mode: 'session' }, context), /session creation/)
        await f.sessions.buildSession('web:topic', undefined, { mode: 'session', agentType: 'verify', parentSessionId: null, createdBySessionId: 'web:root' })
        const reusable = { sessionId: 'web:topic' }
        assert.equal(f.requests.length, 0)
        assert.equal(f.sessions.canReceiveSessionMessage(reusable.sessionId), true)
        for (const content of ['first', 'second']) {
          await f.sessions.deliver(reusable.sessionId, input(content))
          ;(await f.next(reusable.sessionId)).resolve(done(content))
          await waitFor(() => f.facts.some(fact => fact.sessionId === reusable.sessionId && fact.content === content))
        }
        assert.equal((await f.sessions.getChildren('web:root')).length, 0)
        assert.equal(f.reports.length, 0)
        await f.sessions.stop()
        await f.sessions.start()
        assert.equal(f.sessions.getSessionState(reusable.sessionId)?.mode, 'session')
        assert.equal(f.sessions.getSessionState('web:legacy')?.mode, 'task')
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: root omitted mode always uses task, independent of role preferences`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        const context = sourceContext(workspace, f)
        const reusable = JSON.parse(await f.subagent.execute({ description: 'Default task', task: 'Work' }, context))
        assert.equal(reusable.mode, 'task')
        const task = JSON.parse(await f.subagent.execute({ description: 'Preferred task', agent_type: 'verify', task: 'Work' }, context))
        assert.equal(task.mode, 'task')
        const types = (f.sessions as any).deps.agentTypes
        const original = types.resolve
        types.resolve = (name: string) => ({ ...original(name), ...(name === 'verify' ? { defaultMode: 'call' } : {}) })
        const preferred = JSON.parse(await f.subagent.execute({ description: 'Ignored preference', agent_type: 'verify', task: 'Work' }, context))
        assert.equal(preferred.mode, 'task')
        const explicit = JSON.parse(await f.subagent.execute({ description: 'Explicit task', agent_type: 'verify', mode: 'task', task: 'Work' }, context))
        assert.equal(explicit.mode, 'task')
        assert.equal(f.sessions.getSessionState(task.sessionId)?.mode, 'task')
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: task admission returns immediately with fresh context and role tools; completion reports once`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const visibleEvents: string[] = []
      f.bus.on('session.message.appended', ({ sessionId, message }) => {
        if (sessionId === 'web:root' && JSON.stringify(message.content).includes('subagent-complete')) visibleEvents.push(JSON.stringify(message.content))
      })
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root', undefined, { model: 'parent-model' })
        const { child, parent } = await f.spawn()
        const task = await f.next(child)
        assert.equal(task.model, 'fixture')
        assert.ok(!JSON.stringify(task.messages).includes('Parent-only history sentinel'))
        assert.equal(JSON.parse(String(task.messages[0]!.content).split('\n', 1)[0]).role, 'limited')
        assert.ok(!task.names.includes('dangerous'))
        parent.resolve(done('Parent can idle independently'))
        await waitFor(() => f.sessions.getActiveSession('web:root')?.phase === 'idle')
        assert.equal(task.signal.aborted, false)
        assert.equal(f.reports.length, 0)
        const app = new Hono()
        sessionsApiPlugin(f.sessions)(app)
        const graph = await (await app.request('/api/sessions/graph')).json()
        const card = graph.sessions.find((session: any) => session.sessionId === child)
        assert.equal(card.parentToolCallId, 'task-1')
        assert.equal((await store.getState(child))?.parentToolCallId, 'task-1')
        assert.deepEqual([card.mode, card.agentType, card.parentSessionId, card.executionStatus], ['task', 'limited', 'web:root', 'running'])
        assert.deepEqual(await f.sessions.getChildren('web:root'), [])
        await assert.rejects(f.sessions.deliver(child, input('Followup')), /subsequent inputs/)
        task.resolve(done('Task final result'))
        const resumed = await f.next('web:root')
        assert.match(JSON.stringify(resumed.messages), /Task final result/)
        assert.equal(visibleEvents.length, 1)
        assert.match(visibleEvents[0], /Task final result/)
        assert.equal(resumed.messages.filter(message => message.tool_call_id === 'task-1').length, 1)
        await waitFor(() => f.sessions.getSessionState(child)?.completionReported === true)
        f.bus.emit('session.turn.finished', f.facts.find(fact => fact.sessionId === child)!)
        await delay(5)
        assert.equal(f.reports.length, 1)
        resumed.resolve(done())
        await waitFor(() => f.sessions.getActiveSession('web:root')?.phase === 'idle')
        await f.sessions.stop()
        await f.sessions.start()
        assert.equal(f.reports.length, 1)
        assert.equal(f.sessions.getSessionState(child)?.parentToolCallId, 'task-1')
        await assert.rejects(f.sessions.deliver(child, input('Restart followup')), /subsequent inputs/)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: task yield wakes its actual reusable parent and preserves answer authorization`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        await waitFor(() => f.sessions.getActiveSession('web:root')?.phase === 'idle')
        ;(await f.next(child)).resolve(invoke('ask', question))
        const decision = await f.next('web:root')
        const request = f.sessions.yields.get(child)!
        assert.deepEqual(request.recipient, { kind: 'parent', sessionId: 'web:root' })
        decision.resolve(invoke('reply', { request_id: request.id, text: 'B' }))
        const resumed = await f.next(child)
        assert.equal(JSON.parse(String(resumed.messages.filter(message => message.name !== 'runtime-context').at(-1)?.content)).option, 'B')
        assert.equal(f.sessions.yields.get(child), null)
        ;(await f.next('web:root')).resolve(done())
        resumed.resolve(done('Task complete'))
        await waitFor(() => f.sessions.getSessionState(child)?.completionReported === true)
        assert.equal(f.reports.length, 1)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  for (const phase of ['llm', 'tool', 'sleep'] as const) for (const kind of ['decision', 'input'] as const) {
    test(`${Store.name}: child ${kind} actually schedules reusable parent from ${phase}`, async () => {
      await withTempWorkspace(async workspace => {
        const store: SessionStore = new Store(join(workspace, 'sessions'))
        await store.init()
        const f = fixture(workspace, store, phase === 'sleep' ? { sleepMs: 30 } : {})
        const block = Promise.withResolvers<string>()
        let entered = false
        f.tools.register({ name: 'block', description: 'fixture', parameters: { type: 'object', properties: {} },
          execute: async () => { entered = true; return block.promise } })
        try {
          await f.sessions.start()
          const { child, parent } = await f.spawn()
          if (phase === 'sleep') {
            parent.resolve(done())
            await waitFor(() => !f.sessions.getActiveSession('web:root'))
          } else if (phase === 'tool') {
            parent.resolve(invoke('block', {}))
            await waitFor(() => entered)
          }
          ;(await f.next(child)).resolve(invoke('ask', kind === 'decision' ? question : { kind, question: 'Need detail' }))
          await waitFor(() => !!(kind === 'decision' ? f.sessions.yields.get(child) : f.sessions.inputs.get(child)))
          if (phase === 'tool') {
            await delay(10)
            assert.equal(f.sessions.getActiveSession('web:root')?.phase, 'tool')
            block.resolve('Safe tool result')
          }
          const attention = await f.next('web:root')
          assert.match(JSON.stringify(attention.messages), /Your subagent/)
          if (phase === 'llm') assert.equal(parent.signal.aborted, true)
          const request = kind === 'decision' ? f.sessions.yields.get(child)! : f.sessions.inputs.get(child)!
          attention.resolve(invoke('reply', { request_id: request.id, text: kind === 'decision' ? 'B' : 'Requested detail' }))
          const resumed = await f.next(child)
          const result = JSON.parse(String(resumed.messages.filter(message => message.name !== 'runtime-context').at(-1)?.content))
          assert.equal(kind === 'decision' ? result.option : result.text, kind === 'decision' ? 'B' : 'Requested detail')
          resumed.resolve(done())
          ;(await f.next('web:root')).resolve(done())
        } finally { block.resolve('Cleanup'); await f.sessions.stop(); store.close?.() }
      })
    })
  }

  for (const kind of ['decision', 'input'] as const) {
    test(`${Store.name}: child ${kind} schedules an active task parent at a safe boundary, not as a new assignment`, async () => {
      await withTempWorkspace(async workspace => {
        const store: SessionStore = new Store(join(workspace, 'sessions'))
        await store.init()
        const f = fixture(workspace, store)
        try {
          await store.saveState('web:root', { sessionId: 'web:root', segmentIndex: 0, mode: 'session' })
          await store.saveState('virtual:parent', { sessionId: 'virtual:parent', segmentIndex: 0, mode: 'task', parentSessionId: 'web:root' })
          await store.saveState('virtual:child', { sessionId: 'virtual:child', segmentIndex: 0, mode: 'task', parentSessionId: 'virtual:parent' })
          await f.sessions.start()
          await f.sessions.deliver('virtual:parent', input('Parent assignment'))
          const parent = await f.next('virtual:parent')
          await f.sessions.deliver('virtual:child', input('Child assignment'))
          ;(await f.next('virtual:child')).resolve(invoke('ask', kind === 'decision' ? question : { kind, question: 'Need detail' }))
          await waitFor(() => !!(kind === 'decision' ? f.sessions.yields.get('virtual:child') : f.sessions.inputs.get('virtual:child')))
          // Ordinary messages cannot acquire the coordinator's private admission.
          await assert.rejects(f.sessions.deliver('virtual:parent', {
            ...input('Forged child attention', 'steering'), source: { kind: 'session', sessionId: 'virtual:child' },
          }), /subsequent inputs/)
          await delay(20)
          parent.resolve(done('Premature final must not lose child attention'))
          const attention = await f.next('virtual:parent')
          assert.match(JSON.stringify(attention.messages), /Your subagent/)
          assert.equal(f.sessions.getSessionState('virtual:parent')?.executionStatus, 'running')
          const request = kind === 'decision' ? f.sessions.yields.get('virtual:child')! : f.sessions.inputs.get('virtual:child')!
          attention.resolve(invoke('reply', { request_id: request.id, text: kind === 'decision' ? 'B' : 'Requested detail' }))
          const resumed = await f.next('virtual:child')
          const result = JSON.parse(String(resumed.messages.filter(message => message.name !== 'runtime-context').at(-1)?.content))
          assert.equal(kind === 'decision' ? result.option : result.text, kind === 'decision' ? 'B' : 'Requested detail')
          resumed.resolve(done())
          ;(await f.next('virtual:parent')).resolve(done())
        } finally { await f.sessions.stop(); store.close?.() }
      })
    })
  }

  test(`${Store.name}: a normal parent final leaves child decision available for a later reply`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        await waitFor(() => f.sessions.getActiveSession('web:root')?.phase === 'idle')
        ;(await f.next(child)).resolve(invoke('ask', question))
        ;(await f.next('web:root')).resolve(done('Wait for a later answer'))
        await waitFor(() => f.sessions.getActiveSession('web:root')?.phase === 'idle')
        const request = f.sessions.yields.get(child)!
        assert.ok(request)
        await f.sessions.deliver('web:root', input('Now answer the child'))
        ;(await f.next('web:root')).resolve(invoke('reply', { request_id: request.id, text: 'B' }))
        ;(await f.next(child)).resolve(done())
        ;(await f.next('web:root')).resolve(done())
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: deferred linked human escalation resumes only its child without default approval`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        await waitFor(() => f.sessions.getActiveSession('web:root')?.phase === 'idle')
        ;(await f.next(child)).resolve(invoke('ask', question))
        const attention = await f.next('web:root')
        const childRequest = f.sessions.yields.get(child)!
        const source = { sessionId: child, physicalId: childRequest.origin!.physicalId, requestId: childRequest.id }
        attention.resolve(invoke('ask', question))
        const retry = await f.next('web:root')
        assert.match(JSON.stringify(retry.messages), /Waiting child decisions need an explicit relationship/)
        assert.equal(f.sessions.yields.get('web:root'), null)
        assert.ok(f.sessions.yields.get(child))
        retry.resolve(invoke('ask', { ...question, sources: [source] }))
        await waitFor(() => !!f.sessions.yields.get('web:root'))
        assert.ok(f.sessions.yields.get(child), 'Human waiting must not close the child')
        const human = f.sessions.yields.get('web:root')!
        await f.sessions.yields.continueUser('web:root', human.id, 'deferred', 'Human has not answered')
        const resumed = await f.next(child)
        const receipt = JSON.parse(String(resumed.messages.filter(message => message.name !== 'runtime-context').at(-1)?.content))
        assert.equal(receipt.approved, false)
        assert.equal(receipt.disposition, 'deferred')
        assert.equal(receipt.option, undefined)
        assert.equal(f.sessions.yields.get(child), null)
        resumed.resolve(done('Blocked, no authorization'))
        ;(await f.next('web:root')).resolve(done())
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: native admission replay is idempotent and task failures report once`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const work = new InitiativeStore(workspace)
      const alignment = new WorkAlignment(work, {
        state: id => f.sessions.getSessionState(id),
        changed: async () => {},
      })
      f.sessions.alignment = alignment
      const admissions = t.mock.method(alignment, 'prepareDelegation')
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        const context = { ...sourceContext(workspace, f), toolCallId: 'same-tool', toolCallName: 'subagent' }
        const args = { mode: 'task', description: 'Fail once', task: 'Failure' }
        const [first, second] = await Promise.all([f.subagent.execute(args, context), f.subagent.execute(args, context)])
        assert.equal(admissions.mock.callCount(), 1)
        admissions.mock.mockImplementation(() => { throw new Error('Work binding changed after admission') })
        assert.deepEqual(JSON.parse(first), JSON.parse(second))
        const child = JSON.parse(first).sessionId
        ;(await f.next(child)).reject(new Error('Synthetic failure'))
        const parent = await f.next('web:root')
        assert.match(JSON.stringify(parent.messages), /Synthetic failure/)
        await waitFor(() => f.sessions.getSessionState(child)?.completionReported === true)
        assert.equal(JSON.parse(await f.subagent.execute(args, context)).sessionId, child)
        assert.equal(admissions.mock.callCount(), 1, 'A persisted admission is returned without revalidating or rerunning its old Work request')
        assert.equal(f.sessions.listSessions().length, 2)
        assert.equal(f.reports.length, 1)
        parent.resolve(done())
      } finally { await f.sessions.stop(); work.close(); store.close?.() }
    })
  })

  test(`${Store.name}: parent interruption does not cancel task; explicit task cancellation does`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        const task = await f.next(child)
        await f.sessions.deliver('web:root', input('Unrelated question', 'interactive'))
        assert.equal(parent.signal.aborted, true)
        assert.equal(task.signal.aborted, false)
        ;(await f.next('web:root')).resolve(done())
        f.sessions.getActiveSession(child)!.cancel()
        await waitFor(() => f.sessions.getSessionState(child)?.completionReported === true)
        assert.equal(task.signal.aborted, true)
        assert.equal(f.sessions.getSessionState(child)?.executionStatus, 'cancelled')
        assert.equal(f.reports[0]!.type, 'subagent-cancelled')
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: owner deletion cancels and removes unindexed tasks and their persisted traces`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        const task = await f.next(child)
        const physicalId = physicalSessionId(f.sessions.getSessionState(child)!)
        assert.ok(!f.sessions.getSessionState('web:root')!.children?.includes(child))
        assert.deepEqual(await f.sessions.deleteSession('web:root'), [child, 'web:root'])
        assert.equal(task.signal.aborted, true)
        assert.equal(f.sessions.getSessionState('web:root'), null)
        assert.equal(f.sessions.getSessionState(child), null)
        assert.equal(await store.getState(child), null)
        assert.equal(await store.countSessionLog(physicalId), 0)
        assert.equal(f.reports.length, 0)
        await f.sessions.stop()
        await f.sessions.start()
        assert.equal(f.sessions.getSessionState(child), null)
        assert.equal(f.sessions.getSessionState('web:root'), null)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: deletion discovers finished and nested executions but preserves independent topics`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('virtual:task', { id: 'web:root' }, { mode: 'task', parentSessionId: 'web:root' })
        await f.sessions.buildSession('virtual:call', { id: 'virtual:task' }, { mode: 'call', parentSessionId: 'virtual:task' })
        await f.sessions.buildSession('web:topic', { id: 'web:root' }, { mode: 'session', parentSessionId: null, createdBySessionId: 'web:root' })
        await f.sessions.buildSession('virtual:other-task', { id: 'web:topic' }, { mode: 'task', parentSessionId: 'web:topic' })
        const traces: string[] = []
        for (const id of ['virtual:task', 'virtual:call']) {
          const state = f.sessions.getSessionState(id)!
          state.executionStatus = 'completed'
          await store.saveState(id, state)
          traces.push(physicalSessionId(state))
          await store.appendMessages(physicalSessionId(state), [{ role: 'assistant', content: 'Completed trace', timestamp: new Date().toISOString() }])
        }
        assert.equal(f.sessions.getSessionState('web:root')!.children, undefined)
        const app = new Hono()
        sessionsApiPlugin(f.sessions)(app)
        const response = await app.request('/api/sessions/web%3Aroot', { method: 'DELETE' })
        assert.equal(response.status, 200)
        assert.deepEqual((await response.json()).deleted, ['virtual:call', 'virtual:task', 'web:root'])
        for (const id of traces) assert.equal(await store.countSessionLog(id), 0)
        for (const id of ['web:topic', 'virtual:other-task']) assert.ok(await store.getState(id))
        await f.sessions.stop()
        await f.sessions.start()
        assert.deepEqual(f.sessions.listSessions().map(state => state.sessionId).sort(), ['virtual:other-task', 'web:topic'])
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: deletion drains an owned child creation already writing its first log`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const create = store.createSessionLog.bind(store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        store.createSessionLog = async (...args) => { entered.resolve(); await release.promise; await create(...args) }
        const creation = f.sessions.buildSession('virtual:late', { id: 'web:root' }, { mode: 'task', parentSessionId: 'web:root' })
        await entered.promise
        const deletion = f.sessions.deleteSession('web:root')
        release.resolve()
        await creation
        assert.deepEqual(await deletion, ['virtual:late', 'web:root'])
        assert.equal(await store.getState('virtual:late'), null)
        assert.equal(f.sessions.getSessionState('virtual:late'), null)
      } finally { release.resolve(); store.createSessionLog = create; await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: deleting a live call drains its final receipt before removing its trace`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.deliver('web:root', input('Call a worker'))
        ;(await f.next('web:root')).resolve(invoke('call', {
          description: 'Blocking work', task: 'Pending call',
        }, 'call-for-deletion'))
        await waitFor(() => f.sessions.listSessions().some(state => state.mode === 'call'))
        const child = f.sessions.listSessions().find(state => state.mode === 'call')!.sessionId
        const request = await f.next(child)
        const physicalId = physicalSessionId(f.sessions.getSessionState(child)!)
        assert.deepEqual(await f.sessions.deleteSession(child), [child])
        assert.equal(request.signal.aborted, true)
        ;(await f.next('web:root')).resolve(done())
        assert.equal(f.sessions.getSessionState(child), null)
        assert.equal(await store.getState(child), null)
        assert.equal(await store.countSessionLog(physicalId), 0)
        assert.ok(f.sessions.getSessionState('web:root'))
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: an in-flight completion report cannot restore a deleted task`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const save = store.saveState.bind(store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        store.saveState = async (id, state) => {
          if (id === child && state.completionReported) { entered.resolve(); await release.promise }
          await save(id, state)
        }
        ;(await f.next(child)).resolve(done('Finished task'))
        await entered.promise
        const physicalId = physicalSessionId(f.sessions.getSessionState(child)!)
        const deletion = f.sessions.deleteSession('web:root')
        release.resolve()
        assert.deepEqual(await deletion, [child, 'web:root'])
        assert.equal(await store.getState(child), null)
        assert.equal(f.sessions.getSessionState(child), null)
        assert.equal(await store.countSessionLog(physicalId), 0)
      } finally { release.resolve(); store.saveState = save; await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: owner deletion stops a task waiting for a nested call and removes both traces`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        ;(await f.next(child)).resolve(invoke('call', {
          description: 'Nested call', task: 'Still running',
        }, 'nested-call'))
        await waitFor(() => f.sessions.listSessions().some(state => state.mode === 'call'))
        const leaf = f.sessions.listSessions().find(state => state.mode === 'call')!.sessionId
        const request = await f.next(leaf)
        const traces = [child, leaf].map(id => physicalSessionId(f.sessions.getSessionState(id)!))
        assert.deepEqual(await f.sessions.deleteSession('web:root'), [leaf, child, 'web:root'])
        assert.equal(request.signal.aborted, true)
        for (const id of [child, leaf]) {
          assert.equal(await store.getState(id), null)
          assert.equal(f.sessions.getSessionState(id), null)
        }
        for (const id of traces) assert.equal(await store.countSessionLog(id), 0)
        assert.equal(f.reports.length, 0)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: complete V3 matrix rejects tool, script bridge and manager bypasses`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('web:sub', { id: 'web:root' }, { mode: 'session', agentType: 'general', parentSessionId: null })
        await f.sessions.buildSession('virtual:task', { id: 'web:root' }, { mode: 'task', parentSessionId: 'web:root' })
        await f.sessions.buildSession('virtual:leaf', { id: 'virtual:task' }, { mode: 'call', parentSessionId: 'virtual:task' })
        await f.sessions.buildSession('web:fork', { id: 'web:sub', index: 0 })
        await f.sessions.buildSession('web:empty-fork', { id: 'web:sub' })
        assert.equal(f.sessions.getDelegationOwner('web:fork'), undefined)
        assert.deepEqual(f.sessions.getAllowedSubagentModes('web:empty-fork'), ['task', 'call'])
        f.tools.register({ name: 'bridge', description: '', parameters: { type: 'object', properties: {} },
          execute: (args, context) => f.subagent.execute(args, context) })
        const rows = [
          ['web:root', ['task', 'call']], ['web:sub', ['task', 'call']],
          ['virtual:task', ['call']], ['virtual:leaf', []],
        ] as const
        for (const [owner, allowed] of rows) {
          assert.deepEqual(f.sessions.getAllowedSubagentModes(owner), allowed)
          const names = f.sessions.getToolDefinitions(owner).map(tool => tool.name)
          assert.equal(names.includes('subagent'), (allowed as readonly string[]).includes('task'))
          assert.equal(names.includes('call'), (allowed as readonly string[]).includes('call'))
          for (const mode of ['session', 'task', 'call'] as const) {
            const id = `${owner}-${mode}`
            const context = { ...sourceContext(workspace, f), sessionId: owner }
            if (!(allowed as readonly string[]).includes(mode)) {
              await assert.rejects(f.sessions.buildSession(id, { id: owner }, { mode, parentSessionId: owner }), /not allowed|Leaf calls/)
              if (mode === 'session') assert.match(await f.subagent.execute({ mode, task: 'Work', description: id }, context), /session creation/)
              else await assert.rejects(f.subagent.execute({ mode, task: 'Work', description: id }, context), /not allowed|Leaf calls/)
              assert.match(requireToolText(await f.tools.execute('bridge', { mode, task: 'Work', description: id }, context)), /not allowed|Leaf calls|session creation/)
            } else {
              await f.sessions.buildSession(id, { id: owner }, { mode, parentSessionId: owner })
              assert.equal(f.sessions.getSessionState(id)?.mode, mode)
              if (mode === 'call') await assert.rejects(f.sessions.deliver(id, input('Bypass')), /private/)
            }
          }
        }
        for (const owner of ['virtual:task']) {
          const context = { ...sourceContext(workspace, f), sessionId: owner }
          const before = f.sessions.listSessions().length
          assert.match(await f.subagent.execute({ description: 'Omitted mode', task: 'Work', agent_type: 'verify' }, context), /asynchronous delegation is not allowed/)
          assert.equal(f.sessions.listSessions().length, before)
        }
        await assert.rejects(f.sessions.buildSession('virtual:unowned', undefined, { mode: 'call' }), /structural owner/)
        await f.sessions.buildSession('web:no-delegation', undefined, { agentType: 'limited' })
        // Role restrictions are checked even when the execution row itself permits delegation.
        const role = (f.sessions as any).deps.agentTypes.resolve
        ;(f.sessions as any).deps.agentTypes.resolve = (name: string) => name === 'limited'
          ? { ...role(name), allowedTools: ['read'] } : role(name)
        await assert.rejects(f.subagent.execute({ mode: 'task', task: 'Work', description: 'Role bypass' },
          { ...sourceContext(workspace, f), sessionId: 'web:no-delegation' }), /role does not permit/)
        await f.sessions.stop()
        await f.sessions.start()
        assert.deepEqual(f.sessions.getAllowedSubagentModes('web:fork'), ['task', 'call'])
        assert.equal(f.sessions.getSessionState('web:empty-fork')?.parentSessionId, null)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  for (const mode of ['session', 'task'] as const) {
    test(`${Store.name}: ${mode} caller awaits leaf result with multimodal context, borrowed tools and isolated trace`, async () => {
      await withTempWorkspace(async workspace => {
        const store: SessionStore = new Store(join(workspace, 'sessions'))
        await store.init()
        const f = fixture(workspace, store)
        let disconnects = 0
        const callWaits: boolean[] = []
        f.bus.on('session.activity.changed', ({ sessionId }) => {
          if (sessionId === 'web:worker') callWaits.push(f.sessions.isWaitingForCall(sessionId))
        })
        f.tools.register({ name: 'prepare', description: '', parameters: { type: 'object', properties: {} },
          execute: async (_args, context) => {
            context.tools.registerDynamic({ name: 'borrowed', description: '', parameters: { type: 'object', properties: {} },
              execute: async () => disconnects ? 'Premature disconnect' : 'Borrowed tool works' })
            context.tools.setMcpConn('fixture', { disconnect: async () => { disconnects++ } } as any, [])
            return 'Prepared'
          } })
        try {
          await f.sessions.start()
          await f.sessions.buildSession('web:root')
          await f.sessions.buildSession('web:worker', { id: 'web:root' }, {
            mode, parentSessionId: mode === 'session' ? null : 'web:root', model: 'worker-model', reportTo: mode === 'session' ? undefined : 'web:root',
          })
          const physical = SessionManager.currentPhysicalId(f.sessions.getSessionState('web:worker')!)
          await store.appendMessages(physical, [{ role: 'user', timestamp: new Date().toISOString(),
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,c25hcHNob3Q=' } }] }])
          await f.sessions.deliver('web:worker', input('Worker context sentinel'))
          ;(await f.next('web:worker')).resolve(invoke('prepare', {}))
          ;(await f.next('web:worker')).resolve(invoke('call', { task: 'Inspect locally' }, 'leaf-tool'))
          await waitFor(() => f.sessions.listSessions().some(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call'))
          const child = f.sessions.listSessions().find(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call')!.sessionId
          const leaf = await f.next(child)
          assert.equal(f.sessions.getSessionState(child)?.parentToolCallId, 'leaf-tool')
          assert.equal(f.sessions.getSessionState(child)?.description, 'Inspect locally')
          assert.equal(leaf.model, 'worker-model')
          assert.match(JSON.stringify(leaf.messages), /Worker context sentinel/)
          assert.match(JSON.stringify(leaf.messages), /data:image\/png;base64,c25hcHNob3Q=/)
          assert.ok(!JSON.stringify(leaf.messages).includes('leaf-tool'))
          for (const denied of ['subagent', 'call', 'ask', 'reply', 'message', 'cron', 'event_subscribe', 'continuation']) assert.ok(!leaf.names.includes(denied))
          assert.ok(leaf.names.includes('exec'))
          assert.equal(f.sessions.isWaitingForCall('web:worker'), true)
          assert.equal(callWaits.at(-1), true, 'Entering a blocking call publishes its wait state')
          assert.equal(f.reports.length, 0)
          assert.equal(f.requests.filter(request => request.sessionId === 'web:worker' && !request.settled).length, 0)
          const app = new Hono()
          sessionsApiPlugin(f.sessions)(app)
          assert.deepEqual(await (await app.request('/api/sessions/web:worker/stage')).json(), { stage: 'waiting', waitingForCall: true })
          const graph = await (await app.request('/api/sessions/graph')).json()
          assert.equal(graph.sessions.find((state: any) => state.sessionId === 'web:worker').waitingForCall, true)
          leaf.resolve({ ...invoke('invoke_tool', { name: 'borrowed', args: {} }), content: 'PRIVATE LEAF TRACE' })
          const afterTool = await f.next(child)
          assert.equal(afterTool.messages.filter(message => message.role === 'tool').at(-1)?.content, 'Borrowed tool works')
          assert.equal(disconnects, 0)
          const finalResult = `Final leaf result ${'x'.repeat(12_500)}`
          afterTool.resolve(done(finalResult))
          const caller = await f.next('web:worker')
          assert.equal(callWaits.at(-1), false, 'Finishing a blocking call publishes the cleared wait')
          const receipt = JSON.parse(String(caller.messages.find(message => message.tool_call_id === 'leaf-tool')!.content))
          assert.equal(receipt.status, 'completed')
          assert.equal(receipt.result, finalResult)
          assert.equal(receipt.executionId, child)
          assert.equal(receipt.partialWork, '')
          assert.ok(!JSON.stringify(caller.messages).includes('PRIVATE LEAF TRACE'))
          assert.match(JSON.stringify((await f.sessions.getHistory(child)).messages), /PRIVATE LEAF TRACE/)
          assert.equal(caller.messages.filter(message => message.tool_call_id === 'leaf-tool').length, 1)
          assert.equal(f.sessions.isWaitingForCall('web:worker'), false)
          assert.equal(f.reports.length, 0)
          caller.resolve(done('Worker final'))
          await waitFor(() => f.facts.some(fact => fact.sessionId === 'web:worker'))
          const active = f.sessions.getActiveSession('web:worker')
          active?.stop()
          await active?.completion
          assert.equal(disconnects, 1)
          assert.equal(f.reports.filter(report => report.origin?.sessionId === child).length, 0)
        } finally { await f.sessions.stop(); store.close?.() }
      })
    })
  }

  test(`${Store.name}: leaf coordination denial returns blocked with partial work, never silent success or a yield wait`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      let writes = 0
      f.tools.register({ name: 'write-fixture', description: '', parameters: { type: 'object', properties: {} },
        execute: async () => { writes++; return 'Written' } })
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('web:sub', { id: 'web:root' }, { mode: 'task', parentSessionId: 'web:root' })
        await f.sessions.deliver('web:sub', input('Do work'))
        ;(await f.next('web:sub')).resolve(invoke('subagent', { mode: 'call', description: 'Leaf', task: 'Work' }, 'leaf'))
        await waitFor(() => f.sessions.listSessions().some(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call'))
        const child = f.sessions.listSessions().find(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call')!.sessionId
        ;(await f.next(child)).resolve(invoke('write-fixture', {}))
        ;(await f.next(child)).resolve({ ...invoke('ask', question), content: 'Changed one fixture; need permission to continue.' })
        const caller = await f.next('web:sub')
        const receipt = JSON.parse(String(caller.messages.find(message => message.tool_call_id === 'leaf')!.content))
        assert.equal(receipt.status, 'blocked')
        assert.match(receipt.blockedReason, /ask/)
        assert.match(receipt.partialWork, /Changed one fixture/)
        assert.equal(receipt.sideEffectsMayHaveOccurred, true)
        assert.equal(writes, 1)
        assert.equal(f.sessions.yields.get(child), null)
        assert.equal(f.reports.length, 0)
        await assert.rejects(f.sessions.yields.ask(child, { question: 'Choose', options: ['A', 'B', 'C'], defaultOption: 'A' }, new AbortController().signal), /Leaf calls/)
        await assert.rejects(f.sessions.deliver('web:sub', { ...input('Leak'), source: { kind: 'session', sessionId: child } }), /Leaf calls/)
        caller.resolve(invoke('ask', question, 'owner-question'))
        const decision = await f.next('web:root')
        const request = f.sessions.yields.get('web:sub')!
        decision.resolve(invoke('reply', { request_id: request.id, text: 'B' }))
        const afterDecision = await f.next('web:sub')
        ;(await f.next('web:root')).resolve(done())
        afterDecision.resolve(invoke('subagent', { mode: 'call', task: 'Continue with permission', description: 'New leaf' }, 'new-leaf'))
        await waitFor(() => f.sessions.listSessions().filter(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call').length === 2)
        const nextId = f.sessions.listSessions().find(state => state.sessionId !== child && f.sessions.getSessionState(state.sessionId)?.mode === 'call')!.sessionId
        ;(await f.next(nextId)).resolve(done('New permitted result'))
        const final = await f.next('web:sub')
        const second = JSON.parse(String(final.messages.find(message => message.tool_call_id === 'new-leaf')!.content))
        assert.equal(second.status, 'completed')
        assert.equal(second.result, 'New permitted result')
        assert.notEqual(second.executionId, child)
        assert.equal(f.reports.length, 0)
        final.resolve(done())
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: call cancellation propagates and persisted replay never emits completion events`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('web:sub', { id: 'web:root' }, { mode: 'session', parentSessionId: null })
        const controller = new AbortController()
        const context = { ...sourceContext(workspace, f), sessionId: 'web:sub', signal: controller.signal, toolCallId: 'stable', toolCallName: 'call' }
        const args = { task: 'Work', description: 'Cancelled leaf' }
        const first = f.callTool.execute(args, context)
        const duplicate = f.callTool.execute(args, context)
        await waitFor(() => f.sessions.listSessions().some(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call'))
        const child = f.sessions.listSessions().find(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call')!.sessionId
        const request = await f.next(child)
        controller.abort()
        const receipt = JSON.parse(await first)
        assert.equal(receipt.status, 'cancelled')
        assert.equal(request.signal.aborted, true)
        assert.deepEqual(JSON.parse(await duplicate), receipt)
        assert.equal(f.sessions.isWaitingForCall('web:sub'), false)
        assert.equal(f.reports.length, 0)
        await f.sessions.stop()
        await f.sessions.start()
        assert.deepEqual(JSON.parse(await f.callTool.execute(args, context)), receipt)
        assert.equal(f.reports.length, 0)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  for (const outcome of ['stop', 'failure'] as const) {
    test(`${Store.name}: caller ${outcome} cleans blocking child and borrowed resources exactly once`, async () => {
      await withTempWorkspace(async workspace => {
        const store: SessionStore = new Store(join(workspace, 'sessions'))
        await store.init()
        const f = fixture(workspace, store)
        let disconnects = 0
        f.tools.register({ name: 'subagent', description: f.subagent.description, parameters: f.subagent.parameters,
          execute: async (args, context) => {
            context.tools.setMcpConn('owned-resource', { disconnect: async () => { disconnects++ } } as any, [])
            context.tools.registerDynamic({ name: 'borrowed', description: '', parameters: { type: 'object', properties: {} },
              execute: async () => disconnects ? 'closed' : 'usable' })
            return f.subagent.execute(args, context)
          } })
        try {
          await f.sessions.start()
          await f.sessions.buildSession('web:root')
          await f.sessions.buildSession('web:sub', { id: 'web:root' }, { mode: 'session', parentSessionId: null })
          await f.sessions.deliver('web:sub', input('Work'))
          ;(await f.next('web:sub')).resolve(invoke('subagent', { mode: 'call', description: 'Leaf', task: 'Work' }, 'leaf'))
          await waitFor(() => f.sessions.listSessions().some(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call'))
          const child = f.sessions.listSessions().find(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call')!.sessionId
          const leaf = await f.next(child)
          assert.equal(disconnects, 0)
          const parent = f.sessions.getActiveSession('web:sub')!
          if (outcome === 'failure') {
            leaf.reject(new Error('Leaf provider failure'))
            const resumed = await f.next('web:sub')
            const result = JSON.parse(String(resumed.messages.find(message => message.tool_call_id === 'leaf')!.content))
            assert.equal(result.status, 'failed')
            assert.match(result.error, /Leaf provider failure/)
            assert.equal(disconnects, 0)
            resumed.resolve(done())
          }
          parent.stop()
          await parent.completion
          assert.equal(f.sessions.isWaitingForCall('web:sub'), false)
          assert.equal(f.sessions.getActiveSession(child), undefined)
          assert.equal(disconnects, 1)
          assert.equal(f.reports.length, 0)
          const history = (await f.sessions.getHistory('web:sub')).messages
          assert.equal(history.filter(message => message.tool_call_id === 'leaf').length, 1)
          if (outcome === 'stop') assert.equal(leaf.signal.aborted, true)
        } finally { await f.sessions.stop(); store.close?.() }
      })
    })
  }

  test(`${Store.name}: cancelling a caller waits for foreground exec termination before returning`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const exit = Promise.withResolvers<ManagedProcessStatus>()
      const cleanup = Promise.withResolvers<void>()
      let started = false
      let cleaning = false
      let processActive = true
      let background = 0
      const managed = { pid: 98765, command: 'fixture', cwd: workspace, shell: defaultManagedShell(),
        startedAt: new Date(), process: {}, stdoutChunks: [], stderrChunks: [], exitPromise: exit.promise }
      const manager = { terminate: async () => {
        cleaning = true
        await cleanup.promise
        processActive = false
        exit.resolve({ success: false, code: -1, signal: 'SIGTERM' })
        return exit.promise
      } }
      f.tools.register(new ExecTool(workspace, 120_000, new CommandHandlerManager(), manager as any,
        defaultManagedShell(), { runPromiseTask: () => { background++; return 'unexpected' } } as any,
        { startProcess: async () => { started = true; return managed as any } }))
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('web:sub', { id: 'web:root' }, { mode: 'session', parentSessionId: null })
        await f.sessions.deliver('web:sub', input('Work'))
        ;(await f.next('web:sub')).resolve(invoke('subagent', { mode: 'call', task: 'Work', description: 'Exec leaf' }))
        await waitFor(() => f.sessions.listSessions().some(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call'))
        const child = f.sessions.listSessions().find(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call')!.sessionId
        ;(await f.next(child)).resolve(invoke('exec', { script: 'held fixture process' }))
        await waitFor(() => started)
        const parent = f.sessions.getActiveSession('web:sub')!
        let stopped = false
        void parent.completion.then(() => { stopped = true })
        parent.stop()
        await waitFor(() => cleaning)
        assert.equal(stopped, false)
        assert.equal(f.sessions.isWaitingForCall('web:sub'), true)
        cleanup.resolve()
        await parent.completion
        assert.equal(processActive, false)
        assert.equal(background, 0)
        assert.equal(f.reports.length, 0)
        assert.equal(f.sessions.isWaitingForCall('web:sub'), false)
        assert.equal(f.sessions.getActiveSession(child), undefined)
      } finally { cleanup.resolve(); await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: role overrides cannot widen caller capabilities and embedded blocking admission is rejected`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('web:sub', { id: 'web:root' }, { mode: 'session', parentSessionId: null, agentType: 'limited' })
        const context = { ...sourceContext(workspace, f), sessionId: 'web:sub',
          tools: new SessionTools(f.tools, workspace, ['subagent', 'read']) }
        const args = { task: 'Work', description: 'Intersection' }
        assert.match(await f.callTool.execute({ ...args, agent_type: 'general' }, context), /accepts only/)
        await assert.rejects(f.callTool.execute(args, { ...context, toolCallName: 'exec' }), /native call/)
        await assert.rejects(f.callTool.execute(args, { ...context, toolCallName: 'call', scriptInvocation: true }), /native call/)
        assert.equal(f.sessions.listSessions().length, 2)
        const work = f.callTool.execute(args, { ...context, toolCallName: 'call' })
        await waitFor(() => f.sessions.listSessions().some(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call'))
        const child = f.sessions.listSessions().find(state => f.sessions.getSessionState(state.sessionId)?.mode === 'call')!.sessionId
        const leaf = await f.next(child)
        assert.deepEqual(leaf.names, ['read'])
        leaf.resolve(invoke('dangerous', {}))
        const receipt = JSON.parse(await work)
        assert.equal(receipt.status, 'blocked')
        assert.match(receipt.blockedReason, /capability intersection/)
        for (const [content, status] of [
          ['{"status":"blocked","reason":"Missing permission","partialWork":"Inspected context"}', 'blocked'],
          ['Blocked: missing required input.', 'blocked'],
          ['{"status":"failed","error":"Operation failed"}', 'failed'],
          ['Failed: operation could not complete.', 'failed'],
        ]) {
          const declared = f.callTool.execute({ ...args, description: content }, context)
          await waitFor(() => f.sessions.listSessions().some(state => f.sessions.getSessionState(state.sessionId)?.description === content))
          const id = f.sessions.listSessions().find(state => f.sessions.getSessionState(state.sessionId)?.description === content)!.sessionId
          ;(await f.next(id)).resolve(done(content))
          const result = JSON.parse(await declared)
          assert.equal(result.status, status)
          assert.equal(result.sideEffectsMayHaveOccurred, false)
          assert.equal(f.sessions.getSessionState(id)?.executionStatus, 'failed')
        }
        assert.equal(f.reports.length, 0)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: leaf call waits beyond two minutes and still completes`, async t => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        t.mock.timers.enable({ apis: ['setTimeout'] })
        let settled = false
        const work = f.subagent.execute({ mode: 'call', task: 'Long work', description: 'No deadline' },
          sourceContext(workspace, f)).then(result => { settled = true; return result })
        // Admission performs real store I/O; yield without advancing the mocked clock.
        for (let i = 0; !f.requests.length && i < 1000; i++) {
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        const leaf = f.requests[0]
        assert.ok(leaf, 'Call must reach the provider')
        t.mock.timers.tick(10 * 60_000)
        assert.equal(leaf.signal.aborted, false)
        assert.equal(settled, false)
        assert.equal(f.sessions.isWaitingForCall('web:root'), true)
        leaf.resolve(done('Long work completed'))
        const receipt = JSON.parse(await work)
        assert.equal(receipt.status, 'completed')
        assert.equal(receipt.result, 'Long work completed')
        assert.equal(f.sessions.isWaitingForCall('web:root'), false)
      } finally { t.mock.timers.reset(); await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: caller cancellation releases a caller even when the provider ignores cancellation`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { ignoreAbort: true })
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('web:sub', { id: 'web:root' }, { mode: 'session', parentSessionId: null })
        const controller = new AbortController()
        const work = f.subagent.execute({ mode: 'call', task: 'Cancellable work', description: 'Cancellation' },
          { ...sourceContext(workspace, f), sessionId: 'web:sub', signal: controller.signal })
        await waitFor(() => f.requests.length > 0)
        controller.abort()
        const receipt = JSON.parse(await work)
        assert.equal(receipt.status, 'cancelled')
        assert.equal(f.requests[0].signal.aborted, true)
        assert.equal(f.sessions.isWaitingForCall('web:sub'), false)
        const history = JSON.stringify((await f.sessions.getHistory(receipt.sessionId)).messages)
        for (const pending of f.requests) pending.resolve(done('LATE RESPONSE MUST NOT WRITE HISTORY'))
        await delay(5)
        assert.equal(JSON.stringify((await f.sessions.getHistory(receipt.sessionId)).messages), history)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: shutdown cancels task and restart reports once without rerunning it`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        const task = await f.next(child)
        await f.sessions.stop()
        assert.equal(task.signal.aborted, true)
        assert.equal(f.reports.length, 0)
        await f.sessions.start()
        await waitFor(() => f.sessions.getSessionState(child)?.completionReported === true)
        assert.equal(f.sessions.getActiveSession(child), undefined)
        assert.equal(f.reports.length, 1)
        ;(await f.next('web:root')).resolve(done())
        await f.sessions.stop()
        await f.sessions.start()
        assert.equal(f.reports.length, 1)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

test('leaf coordination tools remain denied through direct registry, dynamic invocation and invoke gateway', async () => {
  const base = new Tools('.')
  const denied = ['subagent', 'ask', 'reply', 'message', 'cron', 'cron_add', 'cron_list', 'cron_remove', 'event_subscribe', 'continuation', 'cancel']
  let executions = 0
  for (const name of denied) base.register({ name, description: '', parameters: { type: 'object', properties: {} },
    execute: async () => { executions++; return 'Unexpected execution' } })
  base.register(new InvokeTool())
  for (const name of ['read', 'dangerous', 'exec']) base.register({
    name, description: '', parameters: { type: 'object', properties: {} }, execute: async () => name,
  })
  const caller = new SessionTools(base, '.')
  const tools = new CallTools(caller, '.')
  const reasons: string[] = []
  tools.setExecutionScope('call', [], reason => { reasons.push(reason) })
  const context: ExecutionContext = {
    sessionId: 'virtual:leaf', physicalSessionId: 'leaf-0', channel: 'virtual', chatId: 'leaf',
    messageId: 'leaf-input', senderId: 'fixture', signal: new AbortController().signal, tools,
  }
  for (const name of denied) {
    assert.equal(tools.has(name), false)
    assert.match(requireToolText(await base.execute(name, {}, context)), /Blocked:/)
    tools.registerDynamic({ name, description: '', parameters: { type: 'object', properties: {} },
      execute: async () => { executions++; return 'Unexpected dynamic execution' } })
    assert.match(requireToolText(await tools.executeDynamic(name, {}, context)), /Blocked:/)
    assert.match(requireToolText(await base.execute('invoke_tool', { name, args: {} }, context)), /Blocked:/)
  }
  assert.equal(executions, 0)
  assert.equal(reasons.length, denied.length * 3)
  assert.equal(tools.has('exec'), true)
  assert.match(requireToolText(await base.execute('exec', { timeout_ms: 0 }, context)), /background execution is forbidden/)
  assert.match(requireToolText(await base.execute('invoke_tool', { name: 'exec', args: { timeout_ms: 0 } }, context)), /background execution is forbidden/)
  const narrowed = new CallTools(caller, '.', ['read'])
  narrowed.setExecutionScope('call', [])
  assert.deepEqual(narrowed.names(), ['read'])
  assert.equal(narrowed.canUseDynamic('anything'), false)
  assert.match(requireToolText(await narrowed.execute('dangerous', {}, { ...context, tools: narrowed })), /Blocked:/)
})

test('separate script invocations never share their outer provider admission key', async () => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const f = fixture(workspace, store)
    try {
      await f.sessions.start()
      await f.sessions.buildSession('web:root')
      const context = { ...sourceContext(workspace, f), toolCallId: 'outer-script', toolCallName: 'script' }
      const args = { mode: 'task', description: 'Parallel task', task: 'Analyse' }
      const results = await Promise.all([f.subagent.execute(args, context), f.subagent.execute(args, context)])
      const ids = results.map(result => JSON.parse(result).sessionId)
      assert.notEqual(ids[0], ids[1])
      assert.equal((await f.next(ids[0])).signal.aborted, false)
      assert.equal((await f.next(ids[1])).signal.aborted, false)
    } finally { await f.sessions.stop() }
  })
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: one-shot context previews match the actual tool mode ceiling`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        // A role-only preview must use the role default, not implicitly session.
        const rolePreview = await f.sessions.getContext({ agentType: 'verify' })
        for (const name of ['cron', 'event_subscribe', 'continuation']) {
          assert(!rolePreview.tools.some(tool => tool.name === name))
        }
        const leafPreview = await f.sessions.getContext({ agentType: 'leaf' })
        for (const name of ['subagent', 'ask', 'reply', 'message', 'cancel', 'cron', 'event_subscribe', 'continuation']) {
          assert(!leafPreview.tools.some(tool => tool.name === name))
        }
        const execSchema = leafPreview.tools.find(tool => tool.name === 'exec')!.parameters as any
        assert.equal(execSchema.properties.timeout_ms.minimum, 1)
        assert.equal(execSchema.properties.timeout_ms.maximum, 120000)
        const id = await f.sessions.startSession({ agentType: 'general', mode: 'task', channel: 'virtual', task: 'Preview task' })
        assert(id)
        const request = await f.next(id)
        const actual = await f.sessions.getContext({ sessionId: id })
        const preview = await f.sessions.getContext({ sessionId: id, preview: true })
        assert.equal(actual.source, 'active-history')
        assert.equal(actual.sections?.map(section => section.content).join('\n\n---\n\n'), actual.systemPrompt)
        // A preview must not overwrite live provenance; unmatched/legacy text degrades.
        assert.deepEqual((await f.sessions.getContext({ sessionId: id })).sections, actual.sections)
        const live = f.sessions.getActiveSession(id)!
        const original = live.history[0]!
        live.history[0] = { role: 'system', content: 'Legacy system without provenance' }
        const legacy = await f.sessions.getContext({ sessionId: id })
        assert.equal(legacy.systemPrompt, 'Legacy system without provenance')
        assert.equal(legacy.sections, undefined)
        live.history[0] = original
        assert.equal(preview.source, 'preview')
        const sorted = (tools: { name: string }[]) => tools.map(tool => tool.name).sort()
        assert.deepEqual(sorted(actual.tools), [...request.names].sort())
        assert.deepEqual(sorted(preview.tools), sorted(actual.tools))
        for (const name of ['cron', 'event_subscribe', 'continuation']) assert(!request.names.includes(name))
        assert(request.names.includes('ask'))
        assert(request.names.includes('call'))
        assert(!request.names.includes('subagent'))
        request.resolve(done())
        await waitFor(() => f.sessions.getSessionState(id)?.executionStatus === 'completed')
        const historical = await f.sessions.getContext({ sessionId: id, preview: true })
        assert.deepEqual(sorted(historical.tools), sorted(preview.tools))
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

// Dedicated organizer uses the actual normal session/tool loop, not a test provider loop.
for(const Store of [JsonlSessionStore,SqliteSessionStore]) {
  test(Store.name+': organizer commits across iterations before later provider failure or abort',async()=>withTempWorkspace(async workspace=>{
    const {WorkOrganizer,ORGANIZATION_TOOLS}=await import('../projects/work-organizer.ts')
    const {organizerRecord,organizerSource,organizerPatch}=await import('../testing/work-organization.ts')
    const store:SessionStore=new Store(join(workspace,'sessions'));await store.init()
    const f=fixture(workspace,store,{projectId:'fixture'}),initiatives=new InitiativeStore(workspace)
    initiatives.saveWork(organizerRecord(1),0,'fixture','created');initiatives.saveWork(organizerRecord(2),0,'fixture','created')
    let invalidations=0
    const organizer=new WorkOrganizer(initiatives,{projectId:'fixture',activity:()=>'',physical:id=>{const s=f.sessions.getSessionState(id);return s?physicalSessionId(s):undefined},evidence:async id=>({sources:[organizerSource(Number(id.split('-').at(-1)))],partial:false}),changed:()=>invalidations++})
    for(const tool of organizer.tools())f.tools.register(tool)
    try {
      await f.sessions.start()
      for(const abort of [false,true]){
        const controller=new AbortController(),chatId=abort?'abort':'error',id='work-organizer:'+chatId
        const task=organizer.begin(id,'full',controller.signal)
        const job=f.sessions.startSession({agentType:'work-organizer',mode:'task',channel:'work-organizer',chatId,task,signal:controller.signal,waitForCompletion:true,maxTokens:6000,executionLimits:{allowedTools:ORGANIZATION_TOOLS,inferenceRequests:8,toolCalls:24,argumentBytes:192000}})
        const first=await f.next(id);assert.deepEqual(first.names,[...ORGANIZATION_TOOLS]);first.resolve(invoke('organization_read',{key:organizerRecord(1).key}))
        const second=await f.next(id);assert(String(second.messages.filter(message => message.role === 'tool').at(-1)?.content).includes('Human goal 1'))
        second.resolve(invoke('organization_patch',organizerPatch(1,initiatives.projectFocus()?.revision??0)))
        const paused=await f.next(id)
        assert.equal(initiatives.projectFocus()?.result.groups[0]?.cards?.[0]?.id,'card-1','UI snapshot available while provider awaits next iteration')
        assert(invalidations>=2)
        if(abort)controller.abort(new Error('fixture cancellation'));else paused.reject(new Error('fixture provider failure'))
        await job
        organizer.end()
        assert.equal(initiatives.projectFocus()?.organization?.status,'partial')
        assert.equal(initiatives.projectFocus()?.result.groups[0]?.cards?.[0]?.id,'card-1')
      }
    } finally {organizer.end();await f.sessions.stop();initiatives.close();await store.close?.()}
  }))
}

for(const Store of [JsonlSessionStore,SqliteSessionStore]) for (const limit of [4,8]) {
  test(Store.name+': organizer inference ceiling '+limit+' terminates the normal loop and releases stop',async()=>withTempWorkspace(async workspace=>{
    const store:SessionStore=new Store(join(workspace,'sessions'));await store.init()
    const f=fixture(workspace,store,{projectId:'fixture'})
    f.tools.register({name:'organization_read',optIn:true,description:'Fixture bounded read',parameters:{type:'object',properties:{}},execute:async()=>'{"sources":[]}'})
    try {
      await f.sessions.start()
      const id='work-organizer:budget'
      const job=f.sessions.startSession({agentType:'work-organizer',mode:'task',channel:'work-organizer',chatId:'budget',task:'Bounded fixture',waitForCompletion:true,executionLimits:{allowedTools:['organization_read'],inferenceRequests:limit,toolCalls:24,argumentBytes:192000}})
      for (let n=0; n<limit; n++) (await f.next(id)).resolve(invoke('organization_read',{}))
      await job
      assert.equal(f.requests.filter(r=>r.sessionId===id).length,limit)
      const result=await f.sessions.getExecutionResult(id)
      assert.equal(result?.status,'failed')
      assert.match(result?.error??'',/maximum number of iterations|budget/i)
    } finally {await f.sessions.stop();await store.close?.()}
  }))
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {

}

for(const Store of [JsonlSessionStore,SqliteSessionStore]) {
  test(Store.name+': dedicated organizer finish is terminal at exactly four requests',async()=>withTempWorkspace(async workspace=>{
    const {WorkOrganizer,ORGANIZATION_TOOLS}=await import('../projects/work-organizer.ts')
    const {organizerRecord,organizerSource,organizerPatch}=await import('../testing/work-organization.ts')
    const store:SessionStore=new Store(join(workspace,'sessions'));await store.init()
    const f=fixture(workspace,store,{projectId:'fixture'}),initiatives=new InitiativeStore(workspace)
    for(let i=1;i<=3;i++)initiatives.saveWork(organizerRecord(i),0,'fixture','created')
    const organizer=new WorkOrganizer(initiatives,{projectId:'fixture',activity:()=>'',physical:id=>{const state=f.sessions.getSessionState(id);return state?physicalSessionId(state):undefined},evidence:async id=>({sources:[organizerSource(Number(id.split('-').at(-1)))],partial:false}),changed(){}})
    for(const tool of organizer.tools())f.tools.register(tool)
    try {
      await f.sessions.start()
      const controller=new AbortController(),id='work-organizer:finish-boundary'
      const task=await organizer.initialContext(organizer.begin(id,'delta',controller.signal))
      const job=f.sessions.startSession({agentType:'work-organizer',mode:'task',channel:'work-organizer',chatId:'finish-boundary',task,waitForCompletion:true,executionLimits:{allowedTools:ORGANIZATION_TOOLS,inferenceRequests:4,toolCalls:12,argumentBytes:96000}})
      for(let i=1;i<=3;i++)(await f.next(id)).resolve(invoke('organization_patch',organizerPatch(i,initiatives.projectFocus()?.revision??0)))
      ;(await f.next(id)).resolve(invoke('organization_finish',{}))
      await job
      assert.equal(f.requests.filter(r=>r.sessionId===id).length,4)
      assert.equal((await f.sessions.getExecutionResult(id))?.status,'completed')
      assert.equal(initiatives.projectFocus()?.organization?.status,'completed')
      assert.equal(initiatives.projectFocus()?.organization?.coveredCount,3)
    } finally {organizer.end();await f.sessions.stop();initiatives.close();await store.close?.()}
  }))
}


for(const Store of [JsonlSessionStore,SqliteSessionStore]) {
  test(Store.name+': ordinary bounded task does not terminate on a finish-shaped tool result',async()=>withTempWorkspace(async workspace=>{
    const store:SessionStore=new Store(join(workspace,'sessions'));await store.init()
    const f=fixture(workspace,store)
    f.tools.register({name:'organization_finish',description:'Synthetic ordinary tool',parameters:{type:'object',properties:{}},execute:async()=>JSON.stringify({status:'completed'})})
    try{
      await f.sessions.start()
      const id='virtual:ordinary-finish'
      const job=f.sessions.startSession({agentType:'general',mode:'task',channel:'virtual',chatId:'ordinary-finish',task:'Synthetic test',waitForCompletion:true,
        executionLimits:{allowedTools:['organization_finish'],inferenceRequests:2,toolCalls:2,argumentBytes:1000}})
      ;(await f.next(id)).resolve(invoke('organization_finish',{}))
      ;(await f.next(id)).resolve({content:'Ordinary final',toolCalls:[]})
      await job
      assert.equal(f.requests.filter(r=>r.sessionId===id).length,2)
      assert.equal((await f.sessions.getExecutionResult(id))?.status,'completed')
    }finally{await f.sessions.stop();await store.close?.()}
  }))
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: reviewable task permission, CAS, multi-run history and restart`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      let f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        await f.sessions.buildSession('web:reviewer')
        await f.sessions.buildSession('web:stranger')
        const { child, parent } = await f.spawn()
        parent.resolve(done('Waiting'))
        ;(await f.next(child)).resolve(done('Revision one sentinel'))
        await waitFor(() => f.reports.filter(r => r.type === 'subagent-complete').length === 1 && !f.sessions.getActiveSession(child))
        let task = await f.sessions.taskAction('web:root', child, 'read')
        assert.equal(task.status, 'in_review')
        assert.equal(task.revision, 1)
        assert.equal(f.sessions.getSessionState(child)?.completed, false)
        await assert.rejects(f.sessions.updateSelfMetadata(child, { completed: true }), /review submission/)
        await assert.rejects(f.sessions.taskAction(child, child, 'close', task.version, { revision: 1 }), /creator/)
        await assert.rejects(f.sessions.taskAction('web:stranger', child, 'read'), /denied/)
        await assert.rejects(f.sessions.taskAction('web:reviewer', child, 'close', task.version, { revision: 1 }), /denied/)
        task = await f.sessions.taskAction('web:root', child, 'set_reviewer', task.version, { reviewerSessionId: 'web:reviewer' })
        await assert.rejects(f.sessions.taskAction('web:root', child, 'close', task.version - 1, { revision: 1 }), /version conflict/)
        task = await f.sessions.taskAction('web:reviewer', child, 'request_changes', task.version, { revision: 1 })
        await assert.rejects(f.sessions.deliver(child, { ...input('Implicit restart', 'next-step'), source: { kind: 'session', sessionId: 'web:root' } }), /does not accept subsequent/)
        const firstRunId = task.activeRunId
        await f.sessions.stop()
        f = fixture(workspace, store)
        await f.sessions.start()
        task = await f.sessions.taskAction('web:root', child, 'read')
        assert.equal(task.status, 'changes_requested')
        task = await f.sessions.taskAction('web:root', child, 'run', task.version, { content: 'Please revise with second sentinel' })
        assert.notEqual(task.activeRunId, firstRunId)
        const worker = await f.next(child)
        assert.ok(worker.messages.some(m => String(m.content).includes('Revision one sentinel')))
        assert.ok(worker.messages.some(m => JSON.stringify(m.content).includes('second sentinel')))
        worker.resolve(done('Revision two'))
        await waitFor(() => f.sessions.getSessionState(child)?.task?.revision === 2 && !f.sessions.getActiveSession(child))
        task = await f.sessions.taskAction('web:root', child, 'read')
        await waitFor(() => f.reports.filter(r => r.type === 'subagent-complete').length === 1)
        assert.equal(task.submissions.length, 2)
        await assert.rejects(f.sessions.taskAction('web:reviewer', child, 'close', task.version, { revision: 1 }), /exact current/)
        task = await f.sessions.taskAction('web:reviewer', child, 'close', task.version, { revision: 2 })
        assert.equal(task.status, 'closed')
        assert.equal(task.reviewReceipt?.actorSessionId, 'web:reviewer')
        assert.equal(task.reviewReceipt?.runId, task.activeRunId)
        const loaded = await store.getState(child)
        assert.deepEqual(loaded?.task, task)
        assert.equal(loaded?.completed, true)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: task failed and interrupted runs never submit or accept`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      let f = fixture(workspace, store)
      try {
        await f.sessions.start()
        await f.sessions.buildSession('web:root')
        const { child, parent } = await f.spawn()
        parent.resolve(done())
        ;(await f.next(child)).reject(new Error('Failed reviewable run'))
        await waitFor(() => f.sessions.getSessionState(child)?.completionReported === true && !f.sessions.getActiveSession(child))
        let task = await f.sessions.taskAction('web:root', child, 'read')
        assert.equal(task.status, 'working')
        assert.equal(task.submissions.length, 0)
        await assert.rejects(f.sessions.taskAction('web:root', child, 'close', task.version, { revision: 0 }), /in review/)
        task = await f.sessions.taskAction('web:root', child, 'run', task.version, { content: 'Retry the failed run' })
        ;(await f.next(child)).resolve(done('Success after failure'))
        await waitFor(() => f.sessions.getSessionState(child)?.task?.revision === 1 && f.sessions.getSessionState(child)?.completionReported === true && !f.sessions.getActiveSession(child))
        assert.equal(f.reports.filter(r => r.type === 'subagent-failed').length, 1)
        assert.equal(f.reports.filter(r => r.type === 'subagent-complete').length, 1)
        task = await f.sessions.taskAction('web:root', child, 'read')
        task = await f.sessions.taskAction('web:root', child, 'request_changes', task.version, { revision: 1 })
        await f.sessions.taskAction('web:root', child, 'run', task.version, { content: 'Third run interrupted' })
        await f.next(child)
        await f.sessions.stop()
        // Simulate a crash with a new active run but no receipt for it: old successful receipts remain in the same physical log.
        const interrupted = (await store.getState(child))!
        interrupted.task = { ...interrupted.task!, activeRunId: crypto.randomUUID() }
        interrupted.executionStatus = 'running'
        interrupted.completionReported = false
        await store.saveState(child, interrupted)
        f = fixture(workspace, store)
        await f.sessions.start()
        task = await f.sessions.taskAction('web:root', child, 'read')
        assert.equal(task.status, 'working')
        assert.equal(task.revision, 1, 'An old successful receipt must not submit the interrupted new run')
        assert.equal(f.sessions.getSessionState(child)?.executionStatus, 'cancelled')
        task = await f.sessions.taskAction('web:root', child, 'cancel', task.version)
        assert.equal(task.status, 'cancelled')
        assert.notEqual(f.sessions.getSessionState(child)?.completed, true)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const changes of [false, true]) test(`${Store.name}: managed review ${changes ? 'returns then passes' : 'direct pass'} only delivers accepted result`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions')); await store.init()
      const f = fixture(workspace, store, { managedReview: true })
      try {
        await f.sessions.start(); await f.sessions.buildSession('web:root')
        const receipt = JSON.parse(await f.subagent.execute({ task: 'Original requirement sentinel', title: 'Reviewed', review: { mode: 'agent', criteria: 'Acceptance sentinel', max_rounds: 3 } }, sourceContext(workspace, f)))
        const child = receipt.sessionId
        ;(await f.next(child)).resolve(done('first submission'))
        await waitFor(() => !!f.sessions.getSessionState(child)?.task?.workflow?.reviewerSessionId)
        let reviewer = f.sessions.getSessionState(child)!.task!.workflow!.reviewerSessionId!
        let request = await f.next(reviewer)
        assert.match(JSON.stringify(request.messages), /Original requirement sentinel/)
        assert.match(JSON.stringify(request.messages), /Acceptance sentinel/)
        assert.equal(f.reports.length, 0)
        await assert.rejects(f.sessions.reviewTask(child, child, 1, 'pass', ''), /authority/)
        await assert.rejects(f.sessions.reviewTask(reviewer, child, 0, 'pass', ''), /Stale/)
        if (changes) {
          request.resolve(invoke('task', { action: 'review', sessionId: child, revision: 1, outcome: 'changes_requested', content: 'Add fixed sentinel' }))
          ;(await f.next(reviewer)).resolve(done('Review returned'))
          const second = await f.next(child)
          assert.match(JSON.stringify(second.messages), /first submission/)
          assert.match(JSON.stringify(second.messages), /Add fixed sentinel/)
          assert.equal(f.reports.length, 0)
          second.resolve(done('accepted second submission'))
          const oldReviewer = reviewer
          await waitFor(() => !!f.sessions.getSessionState(child)?.task?.workflow?.reviewerSessionId && f.sessions.getSessionState(child)?.task?.workflow?.reviewerSessionId !== oldReviewer)
          reviewer = f.sessions.getSessionState(child)!.task!.workflow!.reviewerSessionId!
          request = await f.next(reviewer)
          await assert.rejects(f.sessions.reviewTask(oldReviewer, child, 2, 'pass', ''), /authority/)
        }
        request.resolve(invoke('task', { action: 'review', sessionId: child, revision: changes ? 2 : 1, outcome: 'pass' }))
        ;(await f.next(reviewer)).resolve(done('Reviewer final, not delivered'))
        await waitFor(() => f.reports.some(r => r.type === 'subagent-complete'))
        assert.equal(f.reports.length, 1)
        assert.equal(f.reports[0].content, changes ? 'accepted second submission' : 'first submission')
        assert.equal(f.sessions.getSessionState(child)!.task!.status, 'closed')
        assert.equal((await store.getState(child))!.task!.workflow!.terminal, 'passed')
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
  test(`${Store.name}: managed parent review remains open and structured blocked escalates`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions')); await store.init(); const f = fixture(workspace, store, { managedReview: true })
      try {
        await f.sessions.start(); await f.sessions.buildSession('web:root')
        const { sessionId } = JSON.parse(await f.subagent.execute({ mode: 'task', task: 'Requirement', description: 'Parent review' }, sourceContext(workspace, f)))
        ;(await f.next(sessionId)).resolve(done('unaccepted'))
        await waitFor(() => f.reports.length === 1)
        assert.equal(f.reports[0].type, 'subagent-review-requested')
        assert.equal(f.sessions.getSessionState(sessionId)!.task!.status, 'in_review')
        await f.sessions.reviewTask('web:root', sessionId, 1, 'blocked', 'Scope requires new authority')
        assert.equal(f.reports[1].type, 'subagent-failed')
        assert.equal(f.reports.filter(r => r.type === 'subagent-complete').length, 0)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const failure of ['budget', 'worker', 'verdict', 'restart'] as const) test(`${Store.name}: managed review failure ${failure} escalates without success or replay`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions')); await store.init(); const f = fixture(workspace, store, { managedReview: true })
      let restarted: ReturnType<typeof fixture> | undefined
      try {
        await f.sessions.start(); await f.sessions.buildSession('web:root')
        const { sessionId } = JSON.parse(await f.subagent.execute({ mode: 'task', task: 'Requirement', description: 'Failure', review: { mode: 'agent', max_rounds: 1 } }, sourceContext(workspace, f)))
        const first = await f.next(sessionId)
        if (failure === 'worker') first.reject(new Error('Worker failed sentinel'))
        else {
          first.resolve(done('candidate'))
          await waitFor(() => !!f.sessions.getSessionState(sessionId)?.task?.workflow?.reviewerSessionId)
          const reviewer = f.sessions.getSessionState(sessionId)!.task!.workflow!.reviewerSessionId!
          const request = await f.next(reviewer)
          if (failure === 'restart') {
            await f.sessions.stop()
            restarted = fixture(workspace, store, { managedReview: true }); await restarted.sessions.start()
            assert.equal(restarted.requests.filter(r => r.sessionId !== 'web:root').length, 0)
            assert.equal((await store.getState(sessionId))!.task!.workflow!.terminal, 'failed')
            assert.equal(restarted.reports.filter(r => r.type === 'subagent-complete').length, 0)
            return
          }
          if (failure === 'budget') {
            request.resolve(invoke('task', { action: 'review', sessionId, revision: 1, outcome: 'changes_requested', content: 'Needs more work' }))
            ;(await f.next(reviewer)).resolve(done('returned'))
          } else request.resolve(done('PASS in natural language must not count'))
        }
        await waitFor(() => f.reports.some(r => r.type === 'subagent-failed'))
        assert.equal(f.reports.filter(r => r.type === 'subagent-complete').length, 0)
        assert.equal(f.reports.length, 1)
        assert.equal(f.sessions.getSessionState(sessionId)!.task!.workflow!.terminal, 'failed')
      } finally { await restarted?.sessions.stop(); await f.sessions.stop(); store.close?.() }
    })
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: parent review request goes to creator while report_to routes accepted delivery only`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions')); await store.init()
      const f = fixture(workspace, store, { managedReview: true })
      try {
        await f.sessions.start(); await f.sessions.buildSession('web:root'); await f.sessions.buildSession('web:recipient')
        const { sessionId } = JSON.parse(await f.subagent.execute({ mode: 'task', task: 'Requirement', description: 'Routed review', report_to: 'web:recipient' }, sourceContext(workspace, f)))
        ;(await f.next(sessionId)).resolve(done('accepted routed result'))
        await waitFor(() => f.reports.length === 1)
        assert.equal(f.reports[0].type, 'subagent-review-requested')
        assert.equal(f.reports[0].targetSessionId, 'web:root')
        await assert.rejects(f.sessions.reviewTask('web:recipient', sessionId, 1, 'pass', ''), /authority/)
        await f.sessions.reviewTask('web:root', sessionId, 1, 'pass', '')
        assert.equal(f.reports.length, 2)
        assert.equal(f.reports[1].type, 'subagent-complete')
        assert.equal(f.reports[1].targetSessionId, 'web:recipient')
        assert.equal(f.reports[1].content, 'accepted routed result')
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: creator retries failed managed worker in place with stale retry protection`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions')); await store.init()
      const f = fixture(workspace, store, { managedReview: true })
      try {
        await f.sessions.start(); await f.sessions.buildSession('web:root'); await f.sessions.buildSession('web:other')
        const { sessionId } = JSON.parse(await f.subagent.execute({ mode: 'task', task: 'Keep original assignment', description: 'Retry fixture' }, sourceContext(workspace, f)))
        await assert.rejects(f.sessions.taskAction('web:root', sessionId, 'retry', f.sessions.getSessionState(sessionId)!.task!.version), /failed/)
        ;(await f.next(sessionId)).reject(new Error('ECONNRESET fixture'))
        await waitFor(() => f.reports.some(r => r.type === 'subagent-failed'))
        // Completion events are emitted before their report promise settles.
        await delay(10)
        const failed = f.sessions.getSessionState(sessionId)!
        const version = failed.task!.version
        const physicalId = SessionManager.currentPhysicalId(failed)
        await assert.rejects(f.sessions.taskAction('web:other', sessionId, 'retry', version), /denied|creator/)
        const retry = f.sessions.taskAction('web:root', sessionId, 'retry', version)
        const duplicate = assert.rejects(f.sessions.taskAction('web:root', sessionId, 'retry', version), /version|failed|settle/i)
        await retry
        await duplicate
        const continued = await f.next(sessionId)
        assert.equal(SessionManager.currentPhysicalId(f.sessions.getSessionState(sessionId)!), physicalId)
        assert.ok(JSON.stringify(continued.messages).includes('Keep original assignment'))
        assert.ok(JSON.stringify(continued.messages).includes('do not blindly replay'))
        continued.reject(new Error('Second network failure'))
        await waitFor(() => f.reports.filter(r => r.type === 'subagent-failed').length === 2)
        await delay(10)
        const failureIds = f.reports.filter(r => r.type === 'subagent-failed').map(r => r.id)
        assert.equal(new Set(failureIds).size, 2)
        await f.sessions.taskAction('web:root', sessionId, 'retry', f.sessions.getSessionState(sessionId)!.task!.version)
        ;(await f.next(sessionId)).resolve(done('Recovered result'))
        await waitFor(() => f.reports.some(r => r.type === 'subagent-review-requested'))
        await f.sessions.reviewTask('web:root', sessionId, 1, 'pass', '')
        assert.equal(f.reports.filter(r => r.type === 'subagent-complete').length, 1)
        assert.equal(f.sessions.getSessionState(sessionId)!.task!.status, 'closed')
        await assert.rejects(f.sessions.taskAction('web:root', sessionId, 'retry', f.sessions.getSessionState(sessionId)!.task!.version), /failed/)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: subagent review contract rejects invalid fields before creating a child`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions')); await store.init()
      const f = fixture(workspace, store, { managedReview: true })
      try {
        await f.sessions.start(); await f.sessions.buildSession('web:root')
        const advertised = f.subagent.parameters.properties.review as unknown as {
          properties: Record<string, { type: string; minimum?: number; maximum?: number; default?: unknown }>
          additionalProperties: boolean
        }
        assert.equal(advertised.additionalProperties, false)
        assert.deepEqual(Object.keys(advertised.properties).sort(), ['agent_type', 'criteria', 'max_rounds', 'mode'])
        assert.equal(advertised.properties.max_rounds.type, 'integer')
        assert.equal(advertised.properties.max_rounds.minimum, 1)
        assert.equal(advertised.properties.max_rounds.maximum, 10)
        assert.equal(advertised.properties.max_rounds.default, 3)
        const build = f.sessions.buildSession.bind(f.sessions)
        let creates = 0
        f.sessions.buildSession = async (...args) => { creates++; return build(...args) }
        for (const [review, expected] of [
          [{ maxRounds: 3 }, /review\.maxRounds: unknown field\. Use review\.max_rounds instead/],
          [{ agentType: 'verify' }, /Use review\.agent_type instead/],
          [{ unexpected: true }, /review\.unexpected: unknown field/],
          [{ max_rounds: 0 }, /review\.max_rounds/],
          [{ max_rounds: 11 }, /review\.max_rounds/],
          [{ max_rounds: 1.5 }, /review\.max_rounds/],
          [{ max_rounds: '3' }, /review\.max_rounds/],
          [{ mode: 'invalid' }, /review\.mode/],
          [null, /review:/],
        ] as const) {
          const result = await f.subagent.execute({ task: 'Do not start', description: 'Invalid review', review }, sourceContext(workspace, f))
          assert.match(result, expected)
          assert.match(result, /No subagent was started/)
        }
        assert.equal(creates, 0)
        for (const rounds of [1, 3, 10]) {
          const { sessionId } = JSON.parse(await f.subagent.execute({ task: 'Valid review', description: 'Valid review', review: { max_rounds: rounds } }, sourceContext(workspace, f)))
          assert.equal(f.sessions.getSessionState(sessionId)?.task?.workflow?.maxRounds, rounds)
        }
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

test('SessionManager rejects unbudgeted execution outside trusted Project reflector tasks', async () => withTempWorkspace(async workspace => {
  const store = new JsonlSessionStore(join(workspace, 'sessions')); await store.init()
  const f = fixture(workspace, store, { projectId: 'fixture' })
  const base = {
    agentType: 'reflector', channel: 'cron', mode: 'task' as const, task: 'Synthetic admission fixture',
    automation: {
      jobId: 'reflector-fixture', runId: 'fixture', name: 'Fixture', startedAt: new Date().toISOString(),
      contextMode: 'fresh' as const, config: { source: 'learning' as const, schedule: 'manual', agentType: 'reflector' },
    },
    executionLimits: { allowedTools: ['read'], inferenceRequests: null },
  }
  type Options = Parameters<SessionManager['startSession']>[0]
  const invalidCases: Array<[string, Options]> = [
    ['ordinary cron', { ...base, automation: { ...base.automation, config: { ...base.automation.config, source: 'cron' } } }],
    ['encapsulator', { ...base, agentType: 'encapsulator', automation: { ...base.automation, config: { ...base.automation.config, agentType: 'encapsulator' } } }],
    ['non-task', { ...base, mode: 'session' }],
    ['non-cron channel', { ...base, channel: 'web' }],
    ...(['toolCalls', 'argumentBytes'] as const).map(field => [field, {
      ...base, executionLimits: { ...base.executionLimits, [field]: 1 } as unknown as Options['executionLimits'],
    }] satisfies [string, Options]),
  ]
  try {
    await f.sessions.start()
    for (const [label, opts] of invalidCases) {
      const chatId = crypto.randomUUID()
      await assert.rejects(f.sessions.startSession({ ...opts, chatId }), /Invalid one-shot execution limits/, label)
      assert.equal(f.sessions.getSessionState(`${opts.channel}:${chatId}`), null, label)
    }
    assert.equal(f.requests.length, 0)
  } finally { await f.sessions.stop() }
}))

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const status of ['no_change', 'partial', 'blocked'] as const) test(`${Store.name}: reflector exceeds old limits, repairs a receipt and finishes on verification (${status})`, async () => withTempWorkspace(async workspace => {
    const { LearningRuntime } = await import('../agent/learning/pipelines.ts')
    const { LearningTools } = await import('../agent/learning/tools.ts')
    const store: SessionStore = new Store(join(workspace, 'sessions')); await store.init()
    const f = fixture(workspace, store, { projectId: 'fixture' })
    const runtime = new LearningRuntime(f.sessions, 'fixture')
    const tools = new LearningTools(runtime)
    f.tools.register(tools.result)
    f.tools.register(tools.memory)
    let calls = 0, argumentBytes = 0
    f.tools.register({ name: 'search', description: 'Synthetic lookup', parameters: { type: 'object', properties: {}, additionalProperties: true }, execute: async args => {
      calls++; argumentBytes += Buffer.byteLength(JSON.stringify(args)); return 'No additional evidence'
    } })
    // An event-free pending batch isolates finish mechanics from source selection.
    const batch = runtime.ledger.create('reflector', [], [])
    try {
      await f.sessions.start()
      const accepted = Promise.withResolvers<string>()
      const run = runtime.run('reflector', new AbortController().signal, undefined, accepted.resolve)
      const id = await accepted.promise
      await assert.rejects(runtime.run('reflector', new AbortController().signal), /already running/)
      for (let i = 0; i < 7; i++) {
        const request = await f.next(id)
        assert(request.names.includes('search'))
        request.resolve({ content: '', toolCalls: Array.from({ length: 3 }, () => ({
          name: 'search', id: crypto.randomUUID(), arguments: { path: 'v:memory', handler: 'grep', query: 'x'.repeat(5000) },
        })) })
      }
      const invalid = await f.next(id)
      assert.equal(calls, 21)
      assert(argumentBytes > 96_000)
      invalid.resolve(invoke('learning_result', { status: 'partial', summary: 'Incorrect artifact reference.',
        artifactReconciliations: [{ path: 'memory/topics/nonexistent.md', priorRevision: 'a'.repeat(64),
          currentRevision: 'b'.repeat(64), outcome: 'retained', reason: 'Synthetic invalid reconciliation.' }],
      }))
      const correction = await f.next(id)
      assert.match(JSON.stringify(correction.messages.at(-1)), /requires an exact historical artifact and fresh read_wiki/)
      assert(correction.names.includes('learning_memory'))
      correction.resolve(invoke('learning_memory', { action: 'read_wiki', path: 'topics/nonexistent.md' }))
      const last = await f.next(id)
      assert.deepEqual(JSON.parse(String(last.messages.at(-1)?.content)), {
        path: 'memory/topics/nonexistent.md', revision: '', content: '',
      })
      assert(last.names.includes('learning_result'))
      assert.doesNotMatch(JSON.stringify(last.messages), /Host (?:reflector|finish) boundary/)
      const settlement = status === 'no_change' ? run.then(result => assert.equal(result, id)) : assert.rejects(run, new RegExp(status))
      last.resolve(invoke('learning_result', { status, summary: 'No assigned evidence or effects in this fixture; partial/blocked must remain unfinished.' }))
      await settlement
      assert.equal(f.requests.filter(r => r.sessionId === id).length, 10)
      assert.equal((await f.sessions.getExecutionResult(id))?.status, 'completed')
      assert.equal(runtime.ledger.batch(batch.id).state, status === 'no_change' ? 'done' : 'pending')
      assert.equal(runtime.ledger.outcome(id)?.status, status)
    } finally { await f.sessions.stop(); await store.close?.() }
  }))

  test(`${Store.name}: cancelling unbudgeted reflector aborts its in-flight request without acknowledging the batch`, async () => withTempWorkspace(async workspace => {
    const { LearningRuntime } = await import('../agent/learning/pipelines.ts')
    const store: SessionStore = new Store(join(workspace, 'sessions')); await store.init()
    const f = fixture(workspace, store, { projectId: 'fixture' })
    const runtime = new LearningRuntime(f.sessions, 'fixture')
    const batch = runtime.ledger.create('reflector', [], [])
    const controller = new AbortController()
    try {
      await f.sessions.start()
      const accepted = Promise.withResolvers<string>()
      const run = runtime.run('reflector', controller.signal, undefined, accepted.resolve)
      const rejection = assert.rejects(run, /cancel/i)
      const id = await accepted.promise
      const request = await f.next(id)
      controller.abort(new Error('Cancelled reflector fixture'))
      await rejection
      assert(request.signal.aborted)
      assert.equal((await f.sessions.getExecutionResult(id))?.status, 'cancelled')
      assert.equal(runtime.ledger.batch(batch.id).state, 'pending')
      assert.equal(runtime.ledger.outcome(id)?.status, 'blocked')
      assert.equal(runtime.ledger.batch(batch.id).proposal, undefined)
      assert.equal(f.requests.filter(r => r.sessionId === id).length, 1)
    } finally { await f.sessions.stop(); await store.close?.() }
  }))

  test(`${Store.name}: invalid final learning receipt fails without acknowledgement`, async () => withTempWorkspace(async workspace => {
    const { LearningRuntime } = await import('../agent/learning/pipelines.ts')
    const { LearningTools } = await import('../agent/learning/tools.ts')
    const store: SessionStore = new Store(join(workspace, 'sessions')); await store.init()
    const f = fixture(workspace, store, { projectId: 'fixture' })
    const runtime = new LearningRuntime(f.sessions, 'fixture')
    f.tools.register(new LearningTools(runtime).result)
    const batch = runtime.ledger.create('soulReflector', [], [])
    try {
      await f.sessions.start()
      const accepted = Promise.withResolvers<string>()
      const run = runtime.run('soulReflector', new AbortController().signal, undefined, accepted.resolve)
      const rejection = assert.rejects(run, /iterations|budget/)
      const id = await accepted.promise
      // Invalid applied (no effects) must not be mistaken for successful submission.
      for (let i = 0; i < 4; i++) (await f.next(id)).resolve(invoke('learning_result', { status: 'applied', summary: 'Invalid fixture receipt' }))
      await rejection
      assert.equal((await f.sessions.getExecutionResult(id))?.status, 'failed')
      assert.notEqual(runtime.ledger.batch(batch.id).state, 'done')
      assert.notEqual(runtime.ledger.outcome(id)?.status, 'applied')
    } finally { await f.sessions.stop(); await store.close?.() }
  }))
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: last learning work inference saves real lesson before reserved receipt`, async () => withTempWorkspace(async workspace => {
    const { LearningRuntime } = await import('../agent/learning/pipelines.ts')
    const { LearningTools } = await import('../agent/learning/tools.ts')
    const { SkillsManager } = await import('../skills/loader.ts')
    const store: SessionStore = new Store(join(workspace, 'sessions')); await store.init()
    const f = fixture(workspace, store, { projectId: 'fixture' })
    const skills = new SkillsManager(workspace)
    const runtime = new LearningRuntime(f.sessions, 'fixture', skills)
    const tools = new LearningTools(runtime)
    f.tools.register(tools.skill); f.tools.register(tools.result)
    f.tools.register({ name: 'search', description: 'Synthetic evidence', parameters: { type: 'object', properties: {} }, execute: async () => 'Reviewed fixture evidence' })
    const batch = runtime.ledger.create('encapsulator', [], [])
    const name = 'last-work-inference'
    const content = `---\nname: ${name}\ndescription: Separate test evidence from deployment evidence\n---\nExperimental fixture. Passing tests do not prove deployment. Check loaded build independently. Source: synthetic fixture. Counterexample: verified loaded build. Revalidate after deployment.\n`
    try {
      await f.sessions.start()
      const accepted = Promise.withResolvers<string>()
      const run = runtime.run('encapsulator', new AbortController().signal, undefined, accepted.resolve)
      const id = await accepted.promise
      // Six evidence requests leave precisely the seventh work inference and eighth receipt.
      for (let i = 0; i < 6; i++) (await f.next(id)).resolve(invoke('search', {}))
      const work = await f.next(id)
      assert(work.names.includes('learned_skill'))
      work.resolve(invoke('learned_skill', { action: 'save', name, revision: '', content }))
      const finish = await f.next(id)
      assert.deepEqual(finish.names, ['learning_result'])
      assert.equal(runtime.skillStore!.read(name).files['SKILL.md'].toString(), content.trim())
      assert(skills.getSkillDirectory(name))
      assert.equal(runtime.ledger.batch(batch.id).artifacts.length, 1)
      finish.resolve(invoke('learning_result', { status: 'applied', summary: 'Saved a synthetic diagnostic lesson before finish, not a deployment claim.' }))
      assert.equal(await run, id)
      assert.equal(f.requests.filter(r => r.sessionId === id).length, 8)
      assert.equal(runtime.ledger.batch(batch.id).state, 'done')
      assert.equal(runtime.ledger.outcome(id)?.artifacts, 1)
    } finally { await f.sessions.stop(); await store.close?.() }
  }))
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const destination of ['wiki', 'log', 'stale', 'late-check', 'insufficient'] as const) test(`${Store.name}: reflector retention opportunity ${destination} before truthful receipt`, async () => withTempWorkspace(async workspace => {
    const { LearningRuntime } = await import('../agent/learning/pipelines.ts')
    const { LearningTools } = await import('../agent/learning/tools.ts')
    const { LogTool } = await import('../tools/log.ts')
    const { readFile } = await import('node:fs/promises')
    const { projectStoragePath } = await import('../utils/data-paths.ts')
    const store: SessionStore = new Store(join(workspace, 'sessions')); await store.init()
    const f = fixture(workspace, store, { projectId: 'fixture' })
    const runtime = new LearningRuntime(f.sessions, 'fixture')
    const learning = new LearningTools(runtime)
    f.tools.register(learning.memory); f.tools.register(learning.result)
    f.tools.register(new LogTool(workspace, (entry, key, ctx) => learning.appendLog(entry, key, ctx)))
    f.tools.register({ name: 'search', description: 'Synthetic scoped lookup', parameters: { type: 'object', properties: {}, additionalProperties: true }, execute: async () => 'No duplicate in synthetic memory' })
    f.tools.register({ name: 'read', description: 'Synthetic assigned evidence', parameters: { type: 'object', properties: {}, additionalProperties: true }, execute: async () => destination === 'insufficient' ? Array.from({ length: 100 }, (_, i) => `Overview line ${i}: synthetic long-range context; exact call still required, not sufficient evidence.`).join('\n') : 'Fixture source message 0: reported refactor completion did not establish legacy cleanup; no deployment verified.' })
    const quietAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    await store.saveState('web:source', { sessionId: 'web:source', segmentIndex: 0, mode: 'session', lastActivityAt: quietAt, lastUserMessageAt: quietAt })
    const source = { sessionId: 'web:source', physicalId: physicalSessionId({ sessionId: 'web:source', segmentIndex: 0 }), segmentIndex: 0, offset: 0, end: 1 }
    await store.appendMessages(source.physicalId, [{ role: 'user', content: 'Synthetic fixture: reported completion is not verified cleanup.', timestamp: new Date().toISOString() }])
    const batch = runtime.ledger.create('reflector', [source], [])
    const hasEffect = destination === 'wiki' || destination === 'log'
    try {
      await f.sessions.start()
      const accepted = Promise.withResolvers<string>()
      const run = runtime.run('reflector', new AbortController().signal, undefined, accepted.resolve)
      const settlement = !hasEffect ? assert.rejects(run, /partial/) : run
      const id = await accepted.promise
      ;(await f.next(id)).resolve(invoke('read', { path: 'v:sessions/web_source-0/overview' }))
      for (let i = 0; i < 2; i++) (await f.next(id)).resolve(destination === 'insufficient'
        ? invoke('read', { path: 'v:sessions/web_source-0/overview', offset: 101 + i * 100, limit: 100 })
        : invoke('search', { path: 'v:memory', handler: 'grep', query: 'legacy cleanup' }))
      const preparation = await f.next(id)
      assert(preparation.names.includes('read'))
      preparation.resolve(destination === 'wiki' || destination === 'stale'
        ? invoke('learning_memory', { action: 'read_wiki', path: 'topics/fixture-cleanup.md' })
        : destination === 'insufficient'
          ? invoke('read', { path: 'v:sessions/web_source-0/overview', offset: 301, limit: 100 })
          : invoke('search', { path: 'v:memory/events', handler: 'grep', query: 'fixture-cleanup' }))
      const persist = await f.next(id)
      assert(persist.names.includes('learning_memory')); assert(persist.names.includes('log'))
      if (destination === 'wiki' || destination === 'stale') persist.resolve(invoke('learning_memory', { action: 'save_wiki', path: 'topics/fixture-cleanup.md', revision: destination === 'stale' ? 'a'.repeat(64) : '',
        content: '# Fixture cleanup\n\nReported refactor completion does not establish legacy cleanup. Synthetic source; deployment remains unverified.', summary: 'Fixture: refactor completion is not legacy cleanup verification.',
        wikiEvidence: [{ sessionId: source.sessionId, physicalId: source.physicalId, offset: 0, end: 1 }] }))
      else if (destination === 'log') persist.resolve(invoke('log', { who: 'fixture assistant', what: 'Reported refactor completion did not establish legacy cleanup; not independently verified.', summary: 'Fixture: reported completion is not verified cleanup.', session: source.sessionId, key: 'message-0-cleanup', refs: ['v:sessions/web_source-0/full'] }))
      else if (destination === 'late-check') persist.resolve(invoke('learning_memory', { action: 'read_wiki', path: 'topics/fixture-cleanup.md' }))
      else persist.resolve(invoke('read', { path: 'v:sessions/web_source-0/c/1.1' })) // Assigned source remains available.
      const finish = await f.next(id)
      assert(finish.names.includes('read'))
      const retained = runtime.ledger.batch(batch.id)
      assert.equal(retained.events.length, hasEffect ? 1 : 0)
      if (destination === 'stale') assert.match(JSON.stringify(finish.messages), /Wiki changed since read/)
      assert.equal(retained.artifacts.length, destination === 'wiki' ? 1 : 0)
      if (destination === 'wiki') assert.match(await readFile(projectStoragePath(workspace, 'memory/topics/fixture-cleanup.md'), 'utf8'), /Learning provenance[\s\S]*web_source-0/)
      if (destination === 'log') assert.match(await readFile(projectStoragePath(workspace, retained.events[0].path), 'utf8'), /message|reported completion/)
      if (destination === 'insufficient') assert.match(JSON.stringify(finish.messages), /exact call still required/)
      finish.resolve(invoke('learning_result', { status: hasEffect ? 'applied' : 'partial', summary: !hasEffect ? 'Missing source detail, failed stale save or late safety check; nothing saved. Unresolved scope remains partial.' : 'Retained synthetic attributed evidence, not independent cleanup verification; full fixture source reviewed.' }))
      await settlement
      assert.equal(f.requests.filter(r => r.sessionId === id).length, 6)
      assert.equal((await f.sessions.getExecutionResult(id))?.status, 'completed')
      assert.equal(runtime.ledger.batch(batch.id).state, hasEffect ? 'done' : 'pending')
    } finally { await f.sessions.stop(); await store.close?.() }
  }))
}

function followUpUserTurn(content: string): SessionMessageInput {
  const message = input(content)
  return { ...message, source: { kind: 'user', sender: { channel: 'web', chatId: 'root', senderId: 'owner', messageId: message.id, admin: true } } }
}

function registerFollowUpWriter(workspace: string, f: ReturnType<typeof fixture>) {
  const fs = new VirtualFs()
  const handler = createSelfSessionHandler(f.sessions, () => ({ assertActor: (project, id) => {
    assert.equal(project, 'follow-up-fixture')
    return f.sessions.getSessionState(id)!
  } }))
  fs.mount('v:sessions', 'Self metadata', handler.read, undefined, handler.write)
  f.tools.register(new WriteTool(workspace, false, fs))
}

const writeSelf = (patch: Record<string, unknown>) => invoke('write', { path: 'v:sessions/self.json', content: JSON.stringify(patch) })

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: self-check rejects an ungrounded final in the same turn; a saved follow-up wakes once and renews unchanged`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { projectId: 'follow-up-fixture', sleepMs: 120 })
      registerFollowUpWriter(workspace, f)
      try {
        await f.sessions.start()
        f.sessions.startSessionFollowUps()
        await f.sessions.deliver('web:root', followUpUserTurn('Start eval 8421, then report the result'))
        ;(await f.next('web:root')).resolve(done('Eval started'))
        const check = await f.next('web:root')
        assert.match(JSON.stringify(check.messages), /Use 5 \(the minimum\) when the next action can start immediately/)
        assert.doesNotMatch(JSON.stringify(check.messages), /1800/)
        assert.deepEqual(check.names.sort(), ['ask', 'read', 'write'])
        check.resolve(invoke('dangerous', {}, 'forged-self-check-exec'))
        const denied = await f.next('web:root')
        assert.match(String(denied.messages.find(m => m.tool_call_id === 'forged-self-check-exec')!.content), /Not executed/)
        denied.resolve(done('Still waiting'))
        const repair = await f.next('web:root')
        assert.match(JSON.stringify(repair.messages), /this turn is not settled/)
        assert.equal(f.facts.length, 1, 'a bare final did not finish the self-check')
        repair.resolve(writeSelf({ followUp: { next: 'Check the existing eval run 8421', after: 5 } }))
        ;(await f.next('web:root')).resolve(done('Follow-up arranged'))
        await waitFor(() => f.facts.length === 2)
        const queued = (await store.getState('web:root'))!.sessionFollowUp!
        assert.equal(queued.phase, 'follow_up')
        assert.ok(queued.dueAt >= Date.now() + 3500)
        const wake = await f.next('web:root', 8500)
        assert.match(JSON.stringify(wake.messages.at(-1)), /Scheduled Session follow-up.*Check the existing eval run 8421/s)
        assert.ok(wake.names.includes('exec'))
        wake.resolve(done('Still running; same check remains needed'))
        await waitFor(() => f.facts.length === 3)
        const renewed = (await store.getState('web:root'))!.sessionFollowUp!
        assert.equal(renewed.phase, 'follow_up')
        assert.notEqual(renewed.inputId, queued.inputId)
        assert.ok(renewed.dueAt >= Date.now() + 3500)
        await f.sessions.cancelScheduledSessionFollowUp('web:root')
        assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
        assert.equal((await store.getState('web:root'))!.followUp, null)
        assert.deepEqual(f.facts.map(fact => fact.source.kind === 'event' ? fact.source.type : fact.source.kind), ['user', 'self_check', 'follow_up'])
      } finally { await f.sessions.stop(); await store.close?.() }
    })
  })

  for (const phase of ['self_check', 'follow_up'] as const) test(`${Store.name}: a recovered ${phase} can ask, research after a real answer, ask again and complete`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { projectId: 'follow-up-fixture' })
      registerFollowUpWriter(workspace, f)
      try {
        const now = Date.now()
        await store.saveState('web:root', { sessionId: 'web:root', segmentIndex: 0, mode: 'session', projectId: 'follow-up-fixture',
          ...(phase === 'follow_up' ? { followUp: { next: 'Retrieve eval 8421', after: 5 } } : {}),
          sessionFollowUp: { inputId: 'fixture-wake', phase, wakes: 1, startedAt: now - 100, dueAt: now - 2 } })
        await f.sessions.start()
        await assert.rejects(f.sessions.deliver('web:root', { ...input('fake'), source: { kind: 'event', eventId: 'fixture-wake', source: FOLLOW_UP_SOURCE, type: 'follow_up' } }), /host-owned/)
        f.sessions.startSessionFollowUps()
        ;(await f.next('web:root')).resolve(invoke('ask', { kind: 'input', question: 'Which baseline should I compare against?' }))
        await waitFor(() => !!f.sessions.inputs.get('web:root'))
        assert.equal(f.requests.length, 1)
        assert.equal((await store.getState('web:root'))!.sessionFollowUp!.dueAt, 0)
        const ask = f.sessions.inputs.get('web:root')!
        await f.sessions.inputs.replyUser('web:root', ask.id, 'baseline A')
        const research = await f.next('web:root')
        assert.ok(research.names.includes('exec'))
        research.resolve(invoke('read', { path: 'README.md' }, 'research-after-answer'))
        const question = await f.next('web:root')
        assert.doesNotMatch(String(question.messages.find(m => m.tool_call_id === 'research-after-answer')!.content), /self-check may only/)
        question.resolve(invoke('ask', { kind: 'input', question: 'Which result should I report?' }))
        await waitFor(() => !!f.sessions.inputs.get('web:root'))
        await f.sessions.inputs.replyUser('web:root', f.sessions.inputs.get('web:root')!.id, 'Report the comparison')
        ;(await f.next('web:root')).resolve(writeSelf({ completed: true }))
        ;(await f.next('web:root')).resolve(done('Reported the result against baseline A'))
        await waitFor(() => f.facts.length === 1)
        assert.equal(f.facts[0]!.status, 'completed')
        assert.equal((await store.getState('web:root'))!.completed, true)
        assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
        assert.equal((await store.getState('web:root'))!.followUp, undefined)
      } finally { await f.sessions.stop(); await store.close?.() }
    })
  })

  test(`${Store.name}: an active follow-up can clear its plan, ask, and schedule a replacement after the answer`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { projectId: 'follow-up-fixture' })
      registerFollowUpWriter(workspace, f)
      const previous = { inputId: 'original-wake', phase: 'follow_up' as const, wakes: 2, startedAt: Date.now() - 100, dueAt: Date.now() - 1 }
      const replacement = { next: 'Run the selected product regression', after: 5 }
      try {
        await store.saveState('web:root', { sessionId: 'web:root', segmentIndex: 0, mode: 'session', projectId: 'follow-up-fixture',
          followUp: { next: 'Check the old diagnostic route', after: 5 }, sessionFollowUp: previous })
        await f.sessions.start()
        f.sessions.startSessionFollowUps()
        const original = await f.next('web:root')
        assert.match(JSON.stringify(original.messages.at(-1)), /Scheduled Session follow-up.*Check the old diagnostic route/s)
        original.resolve(writeSelf({ followUp: null }))
        const question = await f.next('web:root')
        assert.equal((await store.getState('web:root'))!.followUp, null)
        question.resolve(invoke('ask', { kind: 'decision', question: 'Which route should we use?',
          options: ['Product regression', 'Diagnostic lane'], default_option: 'Product regression' }))
        await waitFor(() => !!f.sessions.yields.get('web:root'))
        assert.equal(f.sessions.sessionFollowUpView('web:root'), null)
        await f.sessions.yields.answerUser('web:root', f.sessions.yields.get('web:root')!.id, 'Product regression')
        ;(await f.next('web:root')).resolve(writeSelf({ followUp: replacement }))
        const finish = await f.next('web:root')
        assert.deepEqual((await store.getState('web:root'))!.followUp, replacement)
        assert.equal(f.sessions.sessionFollowUpView('web:root')?.nextRun, null, 'schedule only when the current turn finishes')
        finish.resolve(done('Product regression arranged'))
        await waitFor(() => f.facts.length === 1)
        const scheduled = (await store.getState('web:root'))!.sessionFollowUp
        assert.ok(scheduled?.dueAt, 'the replacement must be scheduled')
        assert.notEqual(scheduled.inputId, previous.inputId)
        assert.equal(scheduled.wakes, previous.wakes + 1)
        assert.equal(scheduled.startedAt, previous.startedAt)
        const wake = await f.next('web:root', 8500)
        assert.match(JSON.stringify(wake.messages.at(-1)), /Scheduled Session follow-up.*Run the selected product regression/s)
        wake.resolve(writeSelf({ completed: true }))
        ;(await f.next('web:root')).resolve(done('Regression finished'))
        await waitFor(() => f.facts.length === 2)
        assert.deepEqual(f.facts.map(fact => [fact.inputId, followUpPhase(fact.source), fact.status]), [
          [previous.inputId, 'follow_up', 'completed'], [scheduled.inputId, 'follow_up', 'completed'],
        ])
        assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
      } finally { await f.sessions.stop(); await store.close?.() }
    })
  })
}

test('self-check exhausts invalid finals without recursively waking or marking responsibility complete', async () => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const f = fixture(workspace, store, { projectId: 'follow-up-fixture' })
    try {
      await f.sessions.start()
      f.sessions.startSessionFollowUps()
      await f.sessions.deliver('web:root', followUpUserTurn('Normal user turn'))
      ;(await f.next('web:root')).resolve(done())
      for (let i = 0; i < 3; i++) (await f.next('web:root')).resolve(done('I did nothing'))
      await waitFor(() => f.facts.length === 2)
      assert.equal(f.facts[1]!.status, 'failed')
      assert.match(f.facts[1]!.error!, /did not settle/)
      assert.notEqual((await store.getState('web:root'))!.completed, true)
      assert.equal((await store.getState('web:root'))!.sessionFollowUp!.dueAt, 0)
      await delay(50)
      assert.equal(f.requests.length, 4)
    } finally { await f.sessions.stop(); await store.close?.() }
  })
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: an explicit follow-up checks a still-running process after successful turn completion`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { projectId: 'follow-up-fixture', listBackgroundTasks: id =>
        id === 'web:root' ? [{ kind: 'process', status: 'running' }] : [] })
      registerFollowUpWriter(workspace, f)
      try {
        await f.sessions.start()
        f.sessions.startSessionFollowUps()
        await f.sessions.deliver('web:root', followUpUserTurn('Download and check progress'))
        ;(await f.next('web:root')).resolve(writeSelf({ followUp: { next: 'Inspect the existing running download', after: 5 } }))
        const finish = await f.next('web:root')
        assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
        const endedAt = Date.now()
        finish.resolve(done('Download is running'))
        await waitFor(() => f.facts.length === 1)
        const scheduled = (await store.getState('web:root'))!.sessionFollowUp!
        assert.ok(scheduled.dueAt >= endedAt + 5000)
        assert.equal(f.sessions.isSessionBusy('web:root'), true, 'general busy/recovery semantics are unchanged')
        const check = await f.next('web:root', 8500)
        assert.match(JSON.stringify(check.messages.at(-1)), /Scheduled Session follow-up.*Inspect the existing running download/s)
        assert.equal((await store.getState('web:root'))!.sessionFollowUp!.wakes, 1, 'claim succeeded despite the running process')
        check.resolve(writeSelf({ completed: true }))
        ;(await f.next('web:root')).resolve(done('Progress inspected'))
        await waitFor(() => f.facts.length === 2)
        assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
      } finally { await f.sessions.stop(); await store.close?.() }
    })
  })

  for (const phase of ['self_check', 'follow_up'] as const) {
    for (const blocker of ['process', 'child', 'cron'] as const) {
      if (phase === 'follow_up' && blocker === 'process') continue
      test(`${Store.name}: recovered ${phase} stays dormant with pending ${blocker}`, async () => {
        await withTempWorkspace(async workspace => {
          const store = new Store(join(workspace, 'sessions'))
          await store.init()
          const f = fixture(workspace, store, { projectId: 'follow-up-fixture', listBackgroundTasks: id =>
            blocker === 'process' && id === 'web:root' ? [{ kind: 'process', status: 'running' }] : [] })
          try {
            const now = Date.now()
            await store.saveState('web:root', { sessionId: 'web:root', segmentIndex: 0, mode: 'session', projectId: 'follow-up-fixture',
              ...(phase === 'follow_up' ? { followUp: { next: 'Inspect pending work', after: 5 } } : {}),
              sessionFollowUp: { inputId: 'guarded-wake', phase, wakes: 0, startedAt: now, dueAt: now - 1 } })
            await f.sessions.start()
            if (blocker === 'child') await f.sessions.buildSession('virtual:pending-child', { id: 'web:root' }, { mode: 'task' })
            f.sessions.startSessionFollowUps(id => blocker === 'cron' && id === 'web:root')
            await delay(80)
            assert.equal(f.requests.length, 0)
            assert.equal((await store.getState('web:root'))!.sessionFollowUp!.wakes, 0)
          } finally { await f.sessions.stop(); await store.close?.() }
        })
      })
    }
  }
}

for (const work of ['subagent', 'background process', 'cron'] as const) {
  test(`self-check is not created while an owned ${work} is pending`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new JsonlSessionStore(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { projectId: 'follow-up-fixture', listBackgroundTasks: id =>
        work === 'background process' && id === 'web:root' ? [{ kind: 'process', status: 'running' }] : [] })
      try {
        await f.sessions.start()
        f.sessions.startSessionFollowUps(id => work === 'cron' && id === 'web:root')
        if (work === 'subagent') {
          await f.sessions.buildSession('web:root')
          await f.sessions.buildSession('virtual:pending-child', { id: 'web:root' }, { mode: 'task' })
        }
        await f.sessions.deliver('web:root', followUpUserTurn('Start work with its own continuation'))
        ;(await f.next('web:root')).resolve(done('Started'))
        await waitFor(() => f.facts.length === 1)
        assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
        await delay(60)
        assert.equal(f.requests.length, 1)
      } finally { await f.sessions.stop(); await store.close() }
    })
  })
}

test('an already due follow-up stays dormant while a linked cron exists and wakes once after removal', async () => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const f = fixture(workspace, store, { projectId: 'follow-up-fixture' })
    registerFollowUpWriter(workspace, f)
    let cronScheduled = true
    try {
      const now = Date.now()
      await store.saveState('web:root', { sessionId: 'web:root', segmentIndex: 0, mode: 'session', projectId: 'follow-up-fixture',
        followUp: { next: 'Check the existing eval', after: 5 }, sessionFollowUp: { inputId: 'blocked-wake', phase: 'follow_up', wakes: 1, startedAt: now - 100, dueAt: now - 2 } })
      await f.sessions.start()
      f.sessions.startSessionFollowUps(id => id === 'web:root' && cronScheduled)
      await delay(60)
      assert.equal(f.requests.length, 0)
      assert.equal((await store.getState('web:root'))!.sessionFollowUp?.inputId, 'blocked-wake')
      cronScheduled = false
      f.sessions.wakeSessionFollowUps()
      ;(await f.next('web:root')).resolve(writeSelf({ completed: true }))
      ;(await f.next('web:root')).resolve(done('Follow-up finished'))
      await waitFor(() => f.facts.length === 1)
      assert.equal(f.facts[0]!.inputId, 'blocked-wake')
      assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
    } finally { await f.sessions.stop(); await store.close() }
  })
})

function inputText(content: unknown): string {
  return Array.isArray(content) ? content.map(part => part?.text ?? '').join('\n') : String(content ?? '')
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const kind of ['user', 'session', 'event'] as const) {
    test(`${Store.name}: ${kind} input clears an unclaimed follow-up and logs its stale marker immediately before the input`, async () => {
      await withTempWorkspace(async workspace => {
        const store = new Store(join(workspace, 'sessions'))
        await store.init()
        const f = fixture(workspace, store, { projectId: 'follow-up-fixture' })
        registerFollowUpWriter(workspace, f)
        try {
          const now = Date.now(), dueAt = now + 30_000
          await store.saveState('web:root', { sessionId: 'web:root', segmentIndex: 0, mode: 'session', projectId: 'follow-up-fixture',
            followUp: { next: 'Old operation', after: 30 }, sessionFollowUp: { inputId: 'old-wake', phase: 'follow_up', wakes: 0, startedAt: now, dueAt } })
          await f.sessions.start()
          f.sessions.startSessionFollowUps()
          if (kind === 'session') await f.sessions.buildSession('web:peer')
          const app = new Hono()
          sessionsApiPlugin(f.sessions)(app)
          const endpoint = '/api/sessions/web%3Aroot/follow-up'
          const before = await app.request(endpoint)
          assert.equal(before.headers.get('Cache-Control'), 'no-store')
          assert.deepEqual(await before.json(), { sessionId: 'web:root', followUp: { next: 'Old operation', after: 30, nextRun: new Date(dueAt).toISOString() } })
          const replacement = kind === 'user' ? followUpUserTurn('New context') : input('New context')
          if (kind === 'session') replacement.source = { kind: 'session', sessionId: 'web:peer' }
          await f.sessions.deliver('web:root', replacement)
          const request = await f.next('web:root')
          const marker = /<event type="follow_up_stale" source="session-follow-up"/
          assert.match(inputText(request.messages.at(-2)?.content), marker)
          assert.match(JSON.stringify(request.messages.at(-2)), /Old operation/)
          assert.match(JSON.stringify(request.messages.at(-1)), /New context/)
          assert.doesNotMatch(inputText(request.messages.at(-1)?.content), marker)
          assert.deepEqual(await (await app.request(endpoint)).json(), { sessionId: 'web:root', followUp: null })
          const fresh = kind === 'event'
          request.resolve(writeSelf(fresh ? { followUp: { next: 'Different operation', after: 60 } } : { completed: true }))
          ;(await f.next('web:root')).resolve(done('Fresh decision'))
          await waitFor(() => f.facts.length === 1)
          const saved = (await store.getState('web:root'))!
          if (fresh) {
            assert.notEqual(saved.sessionFollowUp?.inputId, 'old-wake')
            assert.equal(saved.followUp?.next, 'Different operation')
          } else {
            assert.equal(saved.followUp, undefined)
            assert.equal(saved.sessionFollowUp, undefined)
          }
          const records = []
          for await (const row of store.readSessionLog(physicalSessionId(saved))) records.push(row)
          const markerIndex = records.findIndex(row => marker.test(inputText(row.content)))
          assert.ok(markerIndex >= 0)
          assert.match(JSON.stringify(records[markerIndex + 1]?.content), /New context/)
          assert.equal(f.facts[0]!.source.kind, kind)
        } finally { await f.sessions.stop(); await store.close?.() }
      })
    })
  }
}

test('a stale follow-up already admitted to the mailbox cannot wake inference after a replacement input', async () => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const f = fixture(workspace, store, { projectId: 'follow-up-fixture' })
    registerFollowUpWriter(workspace, f)
    try {
      await f.sessions.start()
      f.sessions.startSessionFollowUps()
      await f.sessions.deliver('web:root', input('Plan an external check'))
      ;(await f.next('web:root')).resolve(writeSelf({ followUp: { next: 'Old operation', after: 5 } }))
      const final = await f.next('web:root')
      const session = f.sessions.getActiveSession('web:root')
      assert.ok(session instanceof Session)
      const dispatch = session.dispatch.bind(session)
      let releaseWake: (() => void) | undefined
      session.dispatch = (msg, llm) => {
        if (followUpPhase(msg.source) === 'follow_up') releaseWake = () => dispatch(msg, llm)
        else dispatch(msg, llm)
      }
      final.resolve(done('Plan recorded'))
      await waitFor(() => !!releaseWake, 8500)
      await assert.rejects(f.sessions.deliver('web:root', { ...followUpUserTurn('Invalid input'),
        source: { kind: 'session', sessionId: 'web:unknown' } }), /belong to this project/)
      assert.equal((await store.getState('web:root'))!.followUp?.next, 'Old operation')
      await f.sessions.deliver('web:root', followUpUserTurn('Replace the old plan'))
      releaseWake!()
      const replacement = await f.next('web:root')
      assert.match(inputText(replacement.messages.at(-1)?.content), /Replace the old plan/)
      replacement.resolve(writeSelf({ completed: true }))
      ;(await f.next('web:root')).resolve(done('Finished'))
      await waitFor(() => f.facts.length === 2 && session.quiescent)
      assert.equal(f.requests.length, 4, 'the obsolete wake was dropped before inference')
      assert.equal((await store.getState('web:root'))!.sessionFollowUp, undefined)
    } finally { await f.sessions.stop(); await store.close() }
  })
})
