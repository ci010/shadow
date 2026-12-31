import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Bus } from '../bus/bus.ts'
import { ProviderHttpError, type ChatMessage, type LLMProvider } from '../providers/provider.ts'
import { ContextHandoffTool } from '../tools/context-handoff.ts'
import { InvokeTool } from '../tools/invoke-tool.ts'
import { ImportTool } from '../tools/load-tool.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { HandoffManager, type CompactResult } from './handoff/manager.ts'
import { Session } from './session.ts'
import type { SessionState } from './session-store.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'

function createSessionState(sessionId: string): SessionState {
  return { sessionId, segmentIndex: 0, mode: 'session' }
}
import { isRuntimeContextEvent } from './runtime-context-contract.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function withTempWorkspace<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-handoff-test-'))
  try { return await run(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

const llm = { model: 'test-model', maxTokens: 4096, temperature: 0.7, contextWindow: 100_000 }

class StubHandoffManager extends HandoffManager {
  calls = 0
  override async create(
    _sessionId: string,
    _sourcePhysicalId: string,
    targetPhysicalId: string,
    _messages: ChatMessage[],
  ): Promise<CompactResult> {
    this.calls++
    return {
      targetSessionId: targetPhysicalId,
      prompt: `Compacted summary #${this.calls} (${targetPhysicalId})`,
      timestamp: new Date().toISOString(),
      context: { summary: 'test', keyDecisions: [], pendingTasks: [], importantContext: [] } as unknown as CompactResult['context'],
    }
  }
}

test('context_handoff dynamic tool compacts session when called alone via invoke_tool', async () => withTempWorkspace(async workspace => {
  let turn = 0
  const seenHistories: ChatMessage[][] = []
  const provider: LLMProvider = {
    name: 'stub',
    listModels: async () => [],
    async chat(messages) {
      seenHistories.push(messages.slice())
      turn++
      if (turn === 1) {
        return {
          content: null,
          toolCalls: [{ id: 'tc-1', name: 'invoke_tool', arguments: { name: 'context_handoff', args: { reason: 'payload too large' } } }],
          usage: { promptTokens: 50_000, completionTokens: 200, totalTokens: 50_200, cachedTokens: 40_000 },
        }
      }
      return { content: 'Continued in compacted segment', toolCalls: [] }
    },
  }
  const store = new JsonlSessionStore(workspace)
  const bus = new Bus()
  const baseTools = new Tools(workspace)
  const importer = new ImportTool(new Map(), workspace)
  importer.registerBuiltin('context_handoff', new ContextHandoffTool())
  baseTools.register(new InvokeTool(importer))
  const handoff = new StubHandoffManager(provider, llm.contextWindow, { compactV2: false, autoHandoff: false }, workspace, store)
  const state = createSessionState('web:handoff-tool')
  state.projectId = 'fixture'
  state.sessionNotes = 'Here the lead coordinates the investigation.'
  baseTools.register({ name: 'delegate', description: 'fixture', parameters: { type: 'object', properties: {} }, execute: async () => 'unused' })
  const sessionTools = new SessionTools(baseTools, workspace)
  sessionTools.setExecutionScope('session', ['task'])
  const session = new Session(
    workspace,
    state.sessionId,
    state,
    [{ role: 'system', content: 'sys' }],
    provider,
    sessionTools,
    bus,
    store,
    handoff,
    () => {},
  )
  session.teamSnapshot = () => 'Direct member: web:chat-analyst'
  try {
    const done = new Promise<void>(resolve => {
      let settled = false
      bus.on('session.turn.finished', () => { if (!settled) { settled = true; resolve() } })
    })
    session.dispatch({
      kind: 'message',
      id: 'm1',
      timestamp: new Date().toISOString(),
      policy: 'queue',
      source: { kind: 'user', sender: { channel: 'web', chatId: 'handoff-tool', senderId: 'u1', messageId: 'm1', isGroup: false } },
      content: 'please compact',
    }, llm)
    await done
    assert.equal(handoff.calls, 1)
    assert.equal(session.getState().segmentIndex, 1)
    assert.equal(seenHistories.length, 2)
    assert.match(String(seenHistories[1]![1]!.content), /Compacted summary #1/)
    for (const messages of seenHistories) {
      const reminders = messages.filter(message => isRuntimeContextEvent(message) && JSON.stringify(message).includes('the lead coordinates'))
      assert.equal(reminders.length, 1, 'the same agreement is replayed on either side of compaction')
      const team = messages.filter(message => isRuntimeContextEvent(message) && JSON.stringify(message).includes('web:chat-analyst'))
      assert.equal(team.length, 1, 'restore the live roster even when absent from the summary')
    }
  } finally {
    session.stop()
    await handoff.stop()
  }
}))

test('provider failure appends diagnostic runtime-context-provider-failure event for next retry', async () => withTempWorkspace(async workspace => {
  let attempt = 0
  const seenHistories: ChatMessage[][] = []
  const provider: LLMProvider = {
    name: 'copilot',
    listModels: async () => [],
    async chat(messages) {
      seenHistories.push(messages.slice())
      attempt++
      if (attempt === 1) {
        return {
          content: 'first ok',
          toolCalls: [],
          usage: { promptTokens: 40_000, completionTokens: 500, totalTokens: 40_500, cachedTokens: 30_000 },
        }
      }
      if (attempt === 2) {
        throw new ProviderHttpError(408, 'Request Timeout', 'user_request_timeout', {
          provider: 'copilot',
          rejectedRequest: true,
          requestStats: {
            bodyBytes: 3_000_000,
            wireBodyBytes: 1_200_000,
            contentEncoding: 'gzip',
            imageCount: 4,
            imageBase64Bytes: 2_500_000,
          },
        })
      }
      return { content: 'recovered after retry', toolCalls: [] }
    },
  }
  const store = new JsonlSessionStore(workspace)
  const bus = new Bus()
  const baseTools = new Tools(workspace)
  const handoff = new StubHandoffManager(provider, llm.contextWindow, { compactV2: false, autoHandoff: false }, workspace, store)
  const state = createSessionState('web:failure-event')
  const session = new Session(
    workspace,
    state.sessionId,
    state,
    [{ role: 'system', content: 'sys' }],
    provider,
    new SessionTools(baseTools, workspace),
    bus,
    store,
    handoff,
    () => {},
  )
  const waitTurn = () => new Promise<void>(resolve => {
    let settled = false
    bus.on('session.turn.finished', () => { if (!settled) { settled = true; resolve() } })
  })
  try {
    let finished = waitTurn()
    session.dispatch({
      kind: 'message',
      id: 'm1',
      timestamp: new Date().toISOString(),
      policy: 'queue',
      source: { kind: 'user', sender: { channel: 'web', chatId: 'failure-event', senderId: 'u1', messageId: 'm1', isGroup: false } },
      content: 'hello',
    }, llm)
    await finished

    finished = waitTurn()
    session.dispatch({
      kind: 'message',
      id: 'm2',
      timestamp: new Date().toISOString(),
      policy: 'queue',
      source: { kind: 'user', sender: { channel: 'web', chatId: 'failure-event', senderId: 'u1', messageId: 'm1', isGroup: false } },
      content: 'trigger timeout',
    }, llm)
    await finished

    const failureMsg = session.history.find(m =>
      isRuntimeContextEvent(m) && Array.isArray(m.content) && m.content[0]?.type === 'text'
      && m.content[0].text.includes('runtime-context-provider-failure'),
    )
    assert(failureMsg, 'expected provider-failure runtime context event in session history')
    const payload = Array.isArray(failureMsg.content) && failureMsg.content[1]?.type === 'text' ? failureMsg.content[1].text : ''
    assert.match(payload, /HTTP 408/)
    assert.match(payload, /used=40500/)
    assert.match(payload, /window=100000/)
    assert.match(payload, /remaining=59500/)
    assert.match(payload, /cache_rate=75\.0%/)
    assert.match(payload, /body=3000000B/)
    assert.match(payload, /images=4/)
    assert.match(payload, /context_handoff/)

    finished = waitTurn()
    session.dispatch({
      kind: 'control',
      id: 'c1',
      timestamp: new Date().toISOString(),
      source: { kind: 'user', sender: { channel: 'web', chatId: 'failure-event', senderId: 'u1', messageId: 'm1', isGroup: false } },
      command: { type: 'retry' },
    }, llm)
    await finished

    assert.equal(seenHistories.length, 3)
    assert(seenHistories[2]!.some(m =>
      Array.isArray(m.content) && m.content[0]?.type === 'text' && m.content[0].text.includes('runtime-context-provider-failure'),
    ), 'retry inference should include the provider-failure event')
  } finally {
    session.stop()
    await handoff.stop()
  }
}))
