import assert, { deepEqual, equal } from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { LlmRuntimeConfig } from '../agent/llm-config.ts'
import { Bus } from '../bus/bus.ts'
import type { InboundMessage } from '../bus/events.ts'
import type {
  ChatMessage,
  LLMProvider,
  LLMResponse,
  ResponsesProviderState,
} from '../providers/provider.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { BaseSession } from './base-session.ts'
import { isRuntimeContextEvent } from './runtime-context-contract.ts'
import { EphemeralSession } from './ephemeral-session.ts'
import { managedSessionWorkdirRef } from './locality.ts'
import { channelMessageInput } from './input.ts'
import {
  SessionManager,
  type SessionManagerDeps,
} from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState, SessionStore } from './session-store.ts'

const llm: LlmRuntimeConfig = {
  model: 'gpt-6-astra',
  contextWindow: 128_000,
  temperature: 0,
}
const timestamp = '2026-09-10T08:00:00.000Z'
const toolCall: NonNullable<ChatMessage['tool_calls']>[number] = {
  id: 'call_synthetic_1',
  type: 'function',
  function: { name: 'fixture_echo', arguments: '{"text":"tool result"}' },
}
const usage = { promptTokens: 42, completionTokens: 12, totalTokens: 54 }

function providerState(suffix: string, provider: ResponsesProviderState['provider'] = 'copilot'): ResponsesProviderState {
  const reasoning: ResponsesProviderState['reasoning'] = [{
    type: 'reasoning',
    id: `rs_synthetic_${suffix}`,
    encrypted_content: `synthetic-encrypted-${suffix}`,
    summary: [{ type: 'summary_text', text: `Summary ${suffix}` }],
  }]
  return {
    provider,
    model: llm.model,
    reasoning: provider === 'copilot' ? reasoning : [],
    outputItems: [
      ...(provider === 'copilot' ? reasoning : [{
        type: 'reasoning' as const, summary: [],
        content: [{ type: 'reasoning_text' as const, text: `Synthetic DeepSeek reasoning ${suffix}` }],
      }]),
      {
        type: 'message',
        id: `msg_synthetic_${suffix}`,
        role: 'assistant',
        status: 'completed',
        phase: suffix === 'final' ? 'final_answer' : 'commentary',
        content: [{
          type: 'output_text',
          text: suffix === 'final' ? 'Finished' : 'Running fixture tool',
          annotations: [],
        }],
      },
      ...(suffix === 'final' ? [] : [{
        type: 'function_call' as const,
        id: `fc_synthetic_${suffix}`,
        status: 'completed' as const,
        call_id: toolCall.id,
        name: toolCall.function.name,
        arguments: toolCall.function.arguments,
      }]),
    ],
  }
}

function inbound(content: string): InboundMessage {
  return {
    channel: 'test',
    chatId: 'continuity',
    senderId: 'fixture-user',
    messageId: 'fixture-message',
    content,
    timestamp,
  }
}

function scriptedProvider(responses: LLMResponse[], name = 'copilot') {
  const requests: ChatMessage[][] = []
  const provider: LLMProvider = {
    name,
    listModels: () => [llm.model],
    chat: async (messages) => {
      requests.push(structuredClone(messages))
      const response = responses[requests.length - 1]
      assert(response, 'unexpected provider call')
      return response
    },
  }
  return { provider, requests }
}

function historyManager(
  workspace: string,
  store: SessionStore,
  provider: LLMProvider,
): SessionManager {
  return new SessionManager({
    workspace,
    store,
    provider,
    bus: new Bus(),
    tools: new Tools(workspace),
    handoffManager: { shouldHandoff: () => false },
    context: { buildSystemPromptDetails: async () => ({ systemPrompt: 'Synthetic system prompt', sections: [] }) },
    agentTypes: {
      resolve: () => ({
        name: 'fixture',
        description: 'Fixture agent',
        prompt: '',
        defaultMode: 'session',
        source: 'builtin',
      }),
    },
  } as unknown as SessionManagerDeps)
}

class AppendSession extends BaseSession {
  persist(...messages: ChatMessage[]): Promise<void> {
    return this.appendMessages(llm, ...messages)
  }
}

function replayRole(message: { role?: unknown; name?: unknown }) {
  if (message.name !== 'runtime-context') return message.role
  const event = message as ChatMessage
  assert(isRuntimeContextEvent(event))
  assert(Array.isArray(event.content) && event.content[0]?.type === 'text')
  assert.match(event.content[0].text, /^<event type="runtime-context-working-context" /)
  return 'runtime-context'
}

const stores = [
  ['JSONL', (directory: string): SessionStore => new JsonlSessionStore(directory)],
  ['SQLite', (directory: string): SessionStore => new SqliteSessionStore(directory)],
] as const

for (const [name, createStore, providerName] of stores.flatMap(([name, createStore]) =>
  (['copilot', 'deepseek'] as const).map(provider => [name, createStore, provider] as const))) {
  test(`${name}/${providerName}: Responses continuity survives the tool loop, persistence, and resumed context`, async t => {
    await mkdir('.test-data', { recursive: true })
    const workspace = await mkdtemp(join(process.cwd(), '.test-data', 'provider-state-'))
    const directory = join(workspace, 'sessions')
    let store = createStore(directory)
    let manager: SessionManager | undefined
    try {
      await store.init()
      const state: SessionState = {
        ownershipVersion: 2,
        sessionId: 'test:continuity',
        mode: 'session',
        segmentIndex: 3,
        lastKnownTokens: 123,
        config: { model: llm.model },
        workspaceRoot: 'test:root',
        children: ['test:child'],
      }
      const physicalId = SessionManager.currentPhysicalId(state)
      await store.saveState(state.sessionId, state)
      await store.createSessionLog(physicalId, [
        { previous_physical_id: 'test_continuity-2', timestamp },
        { role: 'assistant', content: 'Legacy reply', timestamp },
      ])
      const toolState = providerState('tool', providerName)
      const finalState = providerState('final', providerName)
      const { provider, requests } = scriptedProvider([
        {
          content: null,
          reasoningText: 'Display-only narration',
          providerState: toolState,
          toolCalls: [{
            id: toolCall.id,
            name: toolCall.function.name,
            arguments: { text: 'tool result' },
          }],
          usage,
        },
        { content: 'Finished', providerState: finalState, toolCalls: [] },
      ], providerName)
      const tools = new Tools(workspace)
      tools.register({
        name: toolCall.function.name,
        description: 'Synthetic echo tool',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
        execute: async (args) => String(args.text),
      })
      const session = new EphemeralSession(
        workspace,
        state.sessionId,
        state,
        [
          { role: 'system', content: 'Synthetic system prompt' },
          { role: 'assistant', content: 'Legacy reply' },
        ],
        provider,
        new SessionTools(tools, workspace),
        new Bus(),
        store,
      )
      session.dispatch(channelMessageInput(inbound('Use the fixture tool')), llm)
      await session.completion

      equal(requests.length, 2)
      deepEqual(requests[1].at(-2)?.provider_state, toolState)
      deepEqual(requests[1].at(-2)?.tool_calls, [toolCall])
      equal(requests[1].at(-2)?.reasoning_text, 'Display-only narration')
      const toolTimestamp = requests[1].at(-1)?.timestamp
      assert(toolTimestamp && Number.isFinite(Date.parse(toolTimestamp)))
      deepEqual(requests[1].at(-1), {
        role: 'tool',
        content: 'tool result',
        tool_call_id: toolCall.id,
        name: toolCall.function.name,
        timestamp: toolTimestamp,
      })
      deepEqual(session.history.at(-1)?.provider_state, finalState)
      equal(session.physicalSessionId, physicalId)

      store.close?.()
      store = createStore(directory)
      await store.init()
      deepEqual({ channelSource: undefined, ...await store.getState(state.sessionId) }, { channelSource: undefined, ...state })
      const rawRecords = await Array.fromAsync(store.readSessionLog(physicalId))
      equal(rawRecords.filter(record => record.type === 'model_usage').length, 2)
      const records = rawRecords.filter(record => record.role || 'previous_physical_id' in record)
      const roles = ['assistant', 'runtime-context', 'user', 'assistant', 'tool', 'assistant']
      const tool = roles.indexOf('tool')
      const loggedTool = tool + 1 // segment header in the log, system prompt in the provider request
      equal(records[0].previous_physical_id, 'test_continuity-2')
      deepEqual(records.map(replayRole), [undefined, ...roles])
      deepEqual(session.history.map(replayRole), ['system', ...roles])
      for (let index = 2; index < records.length; index++) {
        equal(session.history[index].timestamp, records[index].timestamp)
        assert(Number.isFinite(Date.parse(session.history[index].timestamp!)))
      }
      deepEqual(records[loggedTool - 1].provider_state, toolState)
      deepEqual(records[loggedTool - 1].tool_calls, [toolCall])
      deepEqual(records[loggedTool - 1].usage, usage)
      equal(records[loggedTool].tool_call_id, toolCall.id)
      deepEqual(records[loggedTool + 1].provider_state, finalState)
      for (const record of records.filter((record) => record.role !== 'assistant')) {
        equal(Object.hasOwn(record, 'provider_state'), false)
      }
      equal(Object.hasOwn(records[1], 'provider_state'), false)

      const resumed = scriptedProvider([{ content: 'Resumed', toolCalls: [] }], providerName)
      manager = historyManager(workspace, store, resumed.provider)
      await manager.start()
      for (const query of [undefined, { shallow: true }, { physicalId }]) {
        const { messages } = await manager.getHistory(state.sessionId, query)
        deepEqual(messages.map(replayRole), roles)
        for (let index = 0; index < messages.length; index++) {
          equal(messages[index].timestamp, records[index + 1].timestamp)
        }
        equal(messages[0].provider_state, undefined)
        deepEqual(messages[tool - 1].provider_state, toolState)
        deepEqual(messages[tool - 1].tool_calls, [toolCall])
        deepEqual(messages[tool - 1].usage, usage)
        equal(messages[tool].tool_call_id, toolCall.id)
        deepEqual(messages[tool + 1].provider_state, finalState)
      }
      await manager.dispatch(inbound('Continue after restart'), llm)
      await t.waitFor(() => {
        equal(resumed.requests.length, 1)
        equal(manager?.getActiveSession(state.sessionId)?.phase, 'idle')
      }, { timeout: 5000 })
      const restoredContext = resumed.requests[0]
      deepEqual(restoredContext.map(replayRole), ['system', ...roles, 'user'])
      deepEqual(restoredContext[loggedTool - 1].provider_state, toolState)
      deepEqual(restoredContext[loggedTool - 1].tool_calls, [toolCall])
      equal(restoredContext[loggedTool].tool_call_id, toolCall.id)
      deepEqual(restoredContext[loggedTool + 1].provider_state, finalState)
      const updated = (await Array.fromAsync(store.readSessionLog(physicalId))).filter(record => record.role || 'previous_physical_id' in record)
      deepEqual(updated.map(replayRole), [undefined, ...roles, 'user', 'assistant'])
      equal(Object.hasOwn(updated.at(-1)!, 'provider_state'), false)
      equal((await store.getState(state.sessionId))?.segmentIndex, 3)
    } finally {
      await manager?.stop()
      store.close?.()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  test(`${name}/${providerName}: provider state is assistant-only when saving and restoring inherited history`, async () => {
    await mkdir('.test-data', { recursive: true })
    const workspace = await mkdtemp(join(process.cwd(), '.test-data', 'provider-state-'))
    let store = createStore(join(workspace, 'sessions'))
    let manager: SessionManager | undefined
    try {
      await store.init()
      const state: SessionState = { ownershipVersion: 2, sessionId: 'test:parent', segmentIndex: 2 }
      const physicalId = SessionManager.currentPhysicalId(state)
      const continuation = providerState('inherited', providerName)
      await store.createSessionLog(physicalId, [
        { previous_physical_id: null, timestamp },
      ])
      const { provider } = scriptedProvider([], providerName)
      const session = new AppendSession(
        workspace,
        state.sessionId,
        state,
        [],
        provider,
        new SessionTools(new Tools(workspace), workspace),
        new Bus(),
        store,
      )
      await session.persist(
        { role: 'system', content: 'System', provider_state: continuation },
        { role: 'user', content: 'User', provider_state: continuation },
        {
          role: 'assistant',
          content: null,
          provider_state: continuation,
          tool_calls: [toolCall],
        },
        {
          role: 'tool',
          content: 'Result',
          tool_call_id: toolCall.id,
          provider_state: continuation,
        },
        { role: 'assistant', content: 'Legacy reply' },
      )
      const records = await Array.fromAsync(store.readSessionLog(physicalId))
      deepEqual(records.map(replayRole), [undefined, 'runtime-context', 'system', 'user', 'assistant', 'tool', 'assistant'])
      const toolIndex = records.findIndex(record => record.role === 'tool')
      deepEqual(records[toolIndex - 1].provider_state, continuation)
      for (const [index, record] of records.entries()) {
        if (index !== toolIndex - 1) equal(Object.hasOwn(record, 'provider_state'), false)
      }

      // External/old logs must not promote non-assistant metadata into context.
      await store.appendRawEvents(physicalId, [
        { role: 'system', content: 'Injected system', provider_state: continuation },
        { role: 'user', content: 'Injected user', provider_state: continuation },
        {
          role: 'tool',
          content: 'Injected result',
          tool_call_id: toolCall.id,
          provider_state: continuation,
        },
      ])
      const childState: SessionState = {
        ownershipVersion: 2,
        sessionId: 'test:child',
        mode: 'session',
        segmentIndex: 0,
        lastActivityAt: timestamp,
        lastKnownTokens: 0,
        parent: { id: state.sessionId, physicalId, index: toolIndex },
        workspaceRoot: state.sessionId,
      }
      await store.saveState(childState.sessionId, childState)
      const childPhysicalId = SessionManager.currentPhysicalId(childState)
      await store.createSessionLog(childPhysicalId, [
        { previous_physical_id: null, timestamp },
        { role: 'user', content: 'Fork continuation', timestamp },
      ])
      store.close?.()
      store = createStore(join(workspace, 'sessions'))
      await store.init()
      deepEqual({ channelSource: undefined, ...await store.getState(childState.sessionId) }, { channelSource: undefined, ...childState })
      manager = historyManager(workspace, store, provider)
      await manager.start()
      const parent = await manager.getHistory(state.sessionId)
      deepEqual(parent.messages.map(replayRole), [
        'runtime-context', 'system', 'user', 'assistant', 'tool', 'assistant', 'system', 'user', 'tool',
      ])
      const assistants = parent.messages.filter((message) => message.role === 'assistant')
      deepEqual(assistants[0].provider_state, continuation)
      equal(assistants[1].provider_state, undefined)
      for (const message of parent.messages.filter((message) => message.role !== 'assistant')) {
        equal(message.provider_state, undefined)
      }
      const child = await manager.getHistory(childState.sessionId)
      deepEqual(child.messages.map(replayRole), [
        'runtime-context', 'system', 'user', 'assistant', 'tool', 'user',
      ])
      deepEqual(child.messages[toolIndex - 2].provider_state, continuation)
      deepEqual(child.messages[toolIndex - 2].tool_calls, [toolCall])
      equal(child.messages[toolIndex - 1].tool_call_id, toolCall.id)
      const truncated = await manager.getHistory(childState.sessionId, { maxMessages: 3 })
      deepEqual(truncated.messages[0].provider_state, continuation)
      equal(truncated.messages[1].tool_call_id, toolCall.id)
      const boundary = await manager.getHistory(childState.sessionId, { maxMessages: 2 })
      deepEqual(boundary.messages.map((message) => message.role), ['user'])
      const shallow = await manager.getHistory(childState.sessionId, { shallow: true })
      equal(shallow.messages.length, 1)
      equal(shallow.messages[0].provider_state, undefined)
      // Startup migrates the legacy state and recovers the unfinished fork input.
      const recovered = await store.getState(childState.sessionId)
      assert(recovered?.recovery?.id)
      deepEqual({ channelSource: undefined, ...recovered }, {
        channelSource: undefined, ...childState, parentSessionId: null, automationVersion: 1,
        workdir: managedSessionWorkdirRef(state.sessionId), executionStatus: 'cancelled',
        recovery: { id: recovered.recovery.id, reason: 'interrupted', pendingToolCalls: 0, userInvolved: false },
      })
    } finally {
      await manager?.stop()
      store.close?.()
      await rm(workspace, { recursive: true, force: true })
    }
  })
}
