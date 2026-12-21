import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { ContextBuilder } from '../agent/context/builder.ts'
import { HandoffManager } from './handoff/manager.ts'
import { Tools } from '../tools/registry.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { physicalSessionId } from './session-identity.ts'
import type { ChatMessage, LLMProvider, LLMResponse } from '../providers/provider.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import { sessionsApiPlugin } from './routes.ts'
import type { SessionMessageInput, SessionTurnFact } from './input.ts'
import type { SessionState, SessionStore, StoredMessage } from './session-store.ts'
import { hasNoAdmittedUserInput } from './response-context.ts'
import { isRuntimeContextEvent } from './runtime-context-contract.ts'
import { ProviderTransportError } from '../providers/provider.ts'
import { CopilotAuthError } from '../providers/copilot.ts'
import { parseSessionRecovery } from './session-store.ts'
import { ToolOutcomeUnknownError } from '../tools/tool.ts'

function assertNoAudienceEvents(messages: ChatMessage[]): void {
  assert(!messages.some(message => message.name === 'runtime-context'
    && JSON.stringify(message.content).includes('runtime-context-audience')))
}

const llm = { model: 'fixture', contextWindow: 128_000, temperature: 0 }
const done = (): LLMResponse => ({ content: 'Finished', toolCalls: [] })
const input = (id: string): SessionMessageInput => ({
  kind: 'message', id, content: 'Perform original request', timestamp: new Date().toISOString(), policy: 'queue',
  source: { kind: 'event', eventId: id, type: 'fixture', source: 'fixture' },
})
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!predicate()) { assert(Date.now() < deadline, 'Timed out waiting for recovery fixture'); await delay(2) }
}
function fixture(workspace: string, store: SessionStore) {
  const calls: Array<{ messages: ChatMessage[]; signal: AbortSignal; resolve: (response: LLMResponse) => void; reject: (error: Error) => void }> = []
  const provider: LLMProvider = {
    name: 'fixture', listModels: () => ['fixture'],
    async chat(messages, _tools, options) {
      const pending = Promise.withResolvers<LLMResponse>()
      const signal = options!.signal!
      const abort = () => pending.reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      calls.push({ messages: structuredClone(messages), signal, resolve: pending.resolve, reject: pending.reject })
      try { signal.throwIfAborted(); return await pending.promise }
      finally { signal.removeEventListener('abort', abort) }
    },
  }
  const bus = new Bus()
  const facts: SessionTurnFact[] = []
  const toolResults: string[] = []
  bus.on('session.turn.finished', fact => { facts.push(fact) })
  bus.on('message.outbound', message => {
    if (message.event === 'tool_result' && message.toolCallId) toolResults.push(message.toolCallId)
  })
  const tools = new Tools(workspace)
  const context = new ContextBuilder(workspace)
  let preparationFails = false
  context.register({ name: 'fixture', getPromptSection: () => {
    if (preparationFails) throw new Error('Fixture preparation failed')
    return 'Synthetic recovery fixture'
  } })
  let emitted = 0
  const sessions = new SessionManager({
    workspace, store, bus, provider, tools, context,
    handoffManager: new HandoffManager(provider, llm.contextWindow, { autoHandoff: false }, workspace, store),
    getLlmRuntimeConfig: () => llm,
    agentTypes: { resolve: () => ({ name: 'general', description: '', prompt: '', source: 'builtin', defaultMode: 'session' }) },
    events: { emit: async () => { emitted++ } },
  } as unknown as SessionManagerDeps)
  const app = new Hono()
  sessionsApiPlugin(sessions)(app)
  return { sessions, calls, tools, app, facts, toolResults, emitted: () => emitted, failPreparation: (fail: boolean) => { preparationFails = fail } }
}
const post = (app: Hono, id: string, action: string, body: object) => app.request(`/api/sessions/${encodeURIComponent(id)}/${action}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
async function seed(store: SessionStore, id: string, state: Partial<SessionState>, messages: Array<Partial<StoredMessage>>) {
  const saved = { sessionId: id, segmentIndex: 0, ...state }
  await store.saveState(id, saved)
  await store.appendMessages(physicalSessionId(saved), messages.map(message => ({
    role: 'user', content: '', timestamp: '2025-01-01T00:00:00Z', ...message,
  })))
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  for (const [failure, category] of [
    [new CopilotAuthError('proxy'), 'proxy'],
    [new CopilotAuthError('missing'), 'credentials-missing'],
    [new CopilotAuthError('expired'), 'credentials-expired'],
    [new CopilotAuthError('denied', 'copilot_access', 403), 'authorization'],
  ] as const) test(`${Store.name}: ${category} provider failure remains actionable after restart without persisting private errors`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-provider-failure'
      let restarted: ReturnType<typeof fixture> | undefined
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].reject(failure)
        await waitFor(() => !!f.sessions.getSessionRecovery(id))
        assert.equal(f.sessions.getSessionRecovery(id)?.providerFailure, category)
        await f.sessions.stop()
        restarted = fixture(workspace, store)
        await restarted.sessions.start()
        const recovery = restarted.sessions.getSessionRecovery(id)
        assert.equal(recovery?.providerFailure, category)
        assert.equal(parseSessionRecovery(recovery)?.providerFailure, category)
        assert.throws(() => parseSessionRecovery({ ...recovery, providerFailure: 'private-upstream-body' }))
        assert.equal(restarted.calls.length, 0)
      } finally { await f.sessions.stop(); await restarted?.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: unknown tool effects persist one result and allow inference to explain and finish`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-unknown-effect'
      let starts = 0
      f.tools.register({
        name: 'fixture_remote', description: '', parameters: { type: 'object', properties: {} },
        execute: async () => {
          starts++
          throw new ToolOutcomeUnknownError('Remote result is unknown')
        },
      })
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].resolve({ content: null, toolCalls: [{ id: 'remote-call', name: 'fixture_remote', arguments: {} }] })
        await waitFor(() => f.calls.length === 2)
        assert.equal(starts, 1)
        assert.equal(f.sessions.getSessionRecovery(id), undefined)
        assert.equal(f.facts.length, 0, 'Uncertainty is a tool outcome, not a failed turn')
        const results = f.calls[1].messages.filter(message => message.tool_call_id === 'remote-call')
        assert.equal(results.length, 1)
        assert.equal(results[0].role, 'tool')
        assert.equal(typeof results[0].content, 'string')
        const receipt = JSON.parse(results[0].content as string)
        assert.equal(receipt.status, 'outcome_unknown')
        assert.equal(receipt.message, 'Remote result is unknown')
        assert.equal(receipt.retryAllowed, false)
        const explanation = 'The remote result is unknown; I did not repeat the operation.'
        f.calls[1].resolve({ content: explanation, toolCalls: [] })
        await waitFor(() => f.facts.length === 1)
        assert.equal(f.sessions.getSessionRecovery(id), undefined)
        assert.equal(starts, 1)
        assert.deepEqual(f.toolResults, ['remote-call'])
        const records = await Array.fromAsync(store.readSessionLog(physicalSessionId(f.sessions.getSessionState(id)!)))
        assert.deepEqual(records.filter(message => message.tool_call_id === 'remote-call').map(message => ({
          role: message.role, content: message.content,
        })), [{ role: 'tool', content: results[0].content }])
        assert.equal(records.filter(message => message.role === 'assistant').at(-1)?.content, explanation)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: provider failure after uncertainty permits Continue after restart without replay acknowledgement`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-unknown-effect-resume'
      let starts = 0
      let restarted: ReturnType<typeof fixture> | undefined
      const tool = {
        name: 'fixture_remote', description: '', parameters: { type: 'object' as const, properties: {} },
        execute: async () => {
          starts++
          throw new ToolOutcomeUnknownError('Remote result is unknown')
        },
      }
      f.tools.register(tool)
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].resolve({ content: null, toolCalls: [{ id: 'remote-call', name: 'fixture_remote', arguments: {} }] })
        await waitFor(() => f.calls.length === 2)
        const originalResult = f.calls[1].messages.filter(message => message.tool_call_id === 'remote-call')
        assert.equal(originalResult.length, 1)
        assert.equal(JSON.parse(originalResult[0].content as string).status, 'outcome_unknown')
        f.calls[1].reject(new ProviderTransportError('response', 'UND_ERR_SOCKET'))
        await waitFor(() => !!f.sessions.getSessionRecovery(id))
        const recovery = f.sessions.getSessionRecovery(id)!
        assert.equal(recovery.reason, 'failed')
        assert.equal(recovery.providerFailure, 'network')
        assert.equal(recovery.pendingToolCalls, 0)
        assert.equal(starts, 1)
        await f.sessions.stop()
        restarted = fixture(workspace, store)
        const restored = restarted
        restored.tools.register(tool)
        await restored.sessions.start()
        assert.equal(restored.calls.length, 0, 'Restart must not automatically resume inference')
        assert.equal(starts, 1, 'Restart must not repeat the uncertain operation')
        assert.deepEqual(restored.sessions.getSessionRecovery(id), recovery)
        assert.equal((await post(restored.app, id, 'resume', { recoveryId: recovery.id })).status, 202)
        await waitFor(() => restored.calls.length === 1)
        assert.equal(starts, 1, 'Continue must not recover or repeat a completed uncertainty receipt')
        // Hydration adds explicit undefined optional fields; compare the persisted wire data.
        assert.deepEqual(JSON.parse(JSON.stringify(restored.calls[0].messages.filter(message => message.tool_call_id === 'remote-call'))),
          JSON.parse(JSON.stringify(originalResult)))
        restored.calls[0].resolve({ content: null, toolCalls: [{ id: 'remote-repeat', name: 'fixture_remote', arguments: {} }] })
        await waitFor(() => restored.calls.length === 2)
        assert.equal(starts, 1, 'The hydrated uncertainty receipt must block an exact invocation under a new call ID')
        const blocked = restored.calls[1].messages.filter(message => message.tool_call_id === 'remote-repeat')
        assert.equal(blocked.length, 1)
        assert.equal(blocked[0].role, 'tool')
        const blockedReceipt = JSON.parse(blocked[0].content as string)
        assert.equal(blockedReceipt.status, 'replay_blocked')
        assert.equal(blockedReceipt.retryAllowed, false)
        restored.calls[1].resolve(done())
        await waitFor(() => restored.facts.length === 1)
        assert.equal(restored.sessions.getSessionRecovery(id), undefined)
        assert.equal(starts, 1)
        assert.deepEqual(f.toolResults, ['remote-call'])
        assert.deepEqual(restored.toolResults, ['remote-repeat'])
        const records = await Array.fromAsync(store.readSessionLog(physicalSessionId(restored.sessions.getSessionState(id)!)))
        assert.equal(records.filter(message => message.tool_call_id === 'remote-call').length, 1)
        assert.equal(records.filter(message => message.tool_call_id === 'remote-repeat').length, 1)
      } finally { await f.sessions.stop(); await restarted?.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: a failed model response requires explicit resume and does not repeat committed tools`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-transport-resume'
      let effects = 0
      f.tools.register({ name: 'fixture_effect', description: '', parameters: { type: 'object', properties: {} },
        execute: async () => { effects++; return 'Committed receipt-one' } })
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].resolve({ content: null, toolCalls: [{ id: 'effect-one', name: 'fixture_effect', arguments: {} }] })
        await waitFor(() => f.calls.length === 2)
        f.calls[1].reject(new ProviderTransportError('response', 'UND_ERR_SOCKET'))
        await waitFor(() => !!f.sessions.getSessionRecovery(id))
        const recovery = f.sessions.getSessionRecovery(id)!
        assert.equal(recovery.reason, 'failed')
        assert.equal(recovery.providerFailure, 'network')
        assert.equal(f.calls.length, 2)
        assert.equal((await post(f.app, id, 'resume', { recoveryId: recovery.id })).status, 202)
        await waitFor(() => f.calls.length === 3)
        assert.equal(effects, 1)
        assert.equal(f.calls[2].messages.filter(message => message.tool_call_id === 'effect-one').length, 1)
        f.calls[2].resolve(done())
        await waitFor(() => f.facts.length === 2)
        assert.equal(f.sessions.getSessionRecovery(id), undefined)
        assert.equal(effects, 1)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: Continue preserves user participation without turning an event into user input`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        for (const [id, source] of [
          ['web:chat-user-continue', { kind: 'user' as const, sender: {
            channel: 'web', chatId: 'chat-user-continue', senderId: 'owner', messageId: 'original',
          } }],
          ['web:chat-event-continue', { kind: 'event' as const, eventId: 'original', type: 'fixture', source: 'fixture' }],
        ] as const) {
          const index = f.calls.length
          await f.sessions.deliver(id, { ...input('original'), source })
          await waitFor(() => f.calls.length === index + 1)
          assert.equal((await post(f.app, id, 'cancel', { requestId: 'original' })).status, 200)
          await waitFor(() => !!f.sessions.getSessionRecovery(id))
          const recovery = f.sessions.getSessionRecovery(id)!
          assert.equal(recovery.userInvolved, source.kind === 'user')
          assert.equal((await post(f.app, id, 'resume', { recoveryId: recovery.id })).status, 202)
          await waitFor(() => f.calls.length === index + 2)
          assertNoAudienceEvents(f.calls[index + 1].messages)
          f.calls[index + 1].resolve(done())
          await waitFor(() => f.facts.length === (index + 2))
          const history = (await f.sessions.getHistory(id, { shallow: true })).messages
          const response = history.filter(message => message.role === 'assistant').at(-1)!
          assert.equal(hasNoAdmittedUserInput(response.responseContext), source.kind !== 'user')
        }
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: older recovery metadata still recognizes a pending user request`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const id = 'web:chat-legacy-user-resume'
      await seed(store, id, { mode: 'session', executionStatus: 'cancelled',
        recovery: { id: 'legacy-recovery', reason: 'stopped' } }, [{
        role: 'user', content: [
          { type: 'text', text: '<sender id="owner" name="owner" chat="direct" />' },
          { type: 'text', text: 'Pending user request' },
        ],
      }])
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        assert.equal(f.sessions.getSessionRecovery(id)?.userInvolved, undefined)
        assert.equal((await post(f.app, id, 'resume', { recoveryId: 'legacy-recovery' })).status, 202)
        await waitFor(() => f.calls.length === 1)
        assertNoAudienceEvents(f.calls[0].messages)
        f.calls[0].resolve(done())
        await waitFor(() => f.facts.length === 1)
        const reply = (await f.sessions.getHistory(id, { shallow: true })).messages.filter(message => message.role === 'assistant').at(-1)!
        assert.equal(hasNoAdmittedUserInput(reply.responseContext), false)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: explicit Stop -> Resume continues saved history once without replaying completed tools`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-stop-resume'
      let effects = 0
      f.tools.register({ name: 'fixture_effect', description: '', parameters: { type: 'object', properties: {} },
        execute: async () => { effects++; return 'Committed receipt-one' } })
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].resolve({ content: null, toolCalls: [{ id: 'effect-one', name: 'fixture_effect', arguments: {} }] })
        await waitFor(() => f.calls.length === 2)
        assert.equal(effects, 1)
        assert.equal((await post(f.app, id, 'cancel', { requestId: 'original' })).status, 200)
        await waitFor(() => !!f.sessions.getSessionRecovery(id))
        const recovery = f.sessions.getSessionRecovery(id)!
        assert.equal(recovery.reason, 'stopped')
        assert.deepEqual((await store.getState(id))!.recovery, recovery)
        const snapshot = await (await f.app.request('/api/sessions/stages')).json()
        assert.deepEqual(snapshot.activity[id].recovery, recovery)
        const results = await Promise.all([post(f.app, id, 'resume', { recoveryId: recovery.id }), post(f.app, id, 'resume', { recoveryId: recovery.id })])
        assert.deepEqual(results.map(result => result.status).sort(), [202, 409])
        await waitFor(() => f.calls.length === 3)
        const history = f.calls[2].messages
        assert.equal(history.filter(message => JSON.stringify(message.content).includes('Perform original request')).length, 1)
        assert.equal(history.filter(message => message.tool_call_id === 'effect-one').length, 1)
        const previous = f.calls[1].messages
        assert.deepEqual(history, previous, 'Continue preserves the exact prior context')
        assert.equal(effects, 1)
        const accepted = await results.find(result => result.status === 202)!.json()
        const resumedActivity = await (await f.app.request('/api/sessions/stages')).json()
        assert.equal(resumedActivity.activity[id].activeRequestId, accepted.requestId)
        f.calls[2].resolve(done())
        await waitFor(() => f.facts.length === 2)
        assert.equal(f.sessions.getSessionRecovery(id), undefined)
        assert.equal((await post(f.app, id, 'resume', { recoveryId: recovery.id })).status, 409)
        await f.sessions.stop()
        const restarted = fixture(workspace, store)
        await restarted.sessions.start()
        assert.equal(restarted.calls.length, 0)
        assert.equal(restarted.sessions.getSessionRecovery(id), undefined)
        await restarted.sessions.stop()
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: restart preserves unfinished calls and Continue executes only missing results`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const id = 'web:chat-crashed'
      const continuity: ChatMessage['provider_state'] = {
        provider: 'copilot', model: llm.model,
        reasoning: [{ type: 'reasoning', id: 'reasoning-original', encrypted_content: 'synthetic-state', summary: [] }],
        outputItems: [
          { type: 'reasoning', id: 'reasoning-original', encrypted_content: 'synthetic-state', summary: [] },
          { type: 'function_call', call_id: 'known', name: 'fixture_effect', arguments: '{}' },
          { type: 'function_call', call_id: 'unknown', name: 'fixture_effect', arguments: '{"value":42}' },
        ],
      }
      await seed(store, id, { mode: 'session', executionStatus: 'running', lastActivityAt: '2025-01-01T00:00:00Z' }, [
        { role: 'user', content: [
          { type: 'text', text: '<sender id="owner" name="owner" chat="direct" />' },
          { type: 'text', text: 'Original interrupted input' },
        ] },
        { role: 'assistant', content: null, provider_state: continuity, reasoning_content: 'Original reasoning', tool_calls: [
          { id: 'known', type: 'function', function: { name: 'fixture_effect', arguments: '{}' } },
          { id: 'unknown', type: 'function', function: { name: 'fixture_effect', arguments: '{"value":42}' } },
        ] },
        { role: 'tool', tool_call_id: 'known', name: 'fixture_effect', content: 'Committed receipt' },
      ])
      await seed(store, 'web:chat-legacy', {}, [{ role: 'user', content: 'Legacy unfinished' }])
      await seed(store, 'web:chat-completed', { mode: 'session', executionStatus: 'running' }, [
        { role: 'user', content: 'Original' }, { role: 'assistant', content: 'Finished' },
      ])
      await seed(store, 'web:chat-empty', { mode: 'session', executionStatus: 'pending' }, [])
      const f = fixture(workspace, store)
      try {
        await f.sessions.start()
        assert.equal(f.calls.length, 0)
        assert.equal(f.emitted(), 0)
        const recovery = f.sessions.getSessionRecovery(id)!
        assert.equal(recovery.reason, 'interrupted')
        assert.equal(recovery.userInvolved, true)
        assert.equal(f.sessions.getSessionRecovery('web:chat-legacy')?.reason, 'interrupted')
        assert.equal(f.sessions.getSessionRecovery('web:chat-completed'), undefined)
        assert.equal(f.sessions.getSessionRecovery('web:chat-empty'), undefined)
        await f.sessions.recoverIncompleteSessions()
        assert.deepEqual(f.sessions.getSessionRecovery(id), recovery)
        const records = await Array.fromAsync(store.readSessionLog(physicalSessionId(f.sessions.getSessionState(id)!)))
        assert.equal(records.length, 3, 'Startup only updates recovery metadata, never the transcript')
        assert.equal(records.filter(record => record.tool_call_id === 'unknown').length, 0)
        await f.sessions.stop()
        const restored = fixture(workspace, store)
        const executions: string[] = []
        restored.tools.register({ name: 'fixture_effect', description: '', parameters: { type: 'object', properties: {} },
          execute: async (args, context) => {
            assert.deepEqual(args, { value: 42 })
            executions.push(context.toolCallId!)
            assert.equal(restored.calls.length, 0, 'Pending calls finish before contacting the provider')
            return 'Recovered result'
          } })
        try {
          await restored.sessions.start()
          assert.deepEqual(restored.sessions.getSessionRecovery(id), recovery)
          assert.equal(restored.calls.length, 0)
          assert.equal((await post(restored.app, 'web:chat-legacy', 'resume', { recoveryId: recovery.id })).status, 409)
          assert.equal((await post(restored.app, id, 'resume', { recoveryId: recovery.id, content: 'Forbidden replay' })).status, 400)
          restored.failPreparation(true)
          assert.equal((await post(restored.app, id, 'resume', { recoveryId: recovery.id })).status, 409)
          assert.equal((await post(restored.app, id, 'resume', { recoveryId: recovery.id, acknowledgeToolReplay: true })).status, 500)
          assert.deepEqual(restored.sessions.getSessionRecovery(id), recovery)
          restored.failPreparation(false)
          assert.equal((await post(restored.app, id, 'resume', { recoveryId: recovery.id, acknowledgeToolReplay: true })).status, 202)
          await waitFor(() => restored.calls.length === 1)
          assertNoAudienceEvents(restored.calls[0].messages)
          assert.deepEqual(restored.calls[0].messages.filter(message => message.role === 'tool').map(message => message.tool_call_id), ['known', 'unknown'])
          assert.equal(restored.calls[0].messages.filter(message => message.name !== 'runtime-context').at(-1)!.content, 'Recovered result')
          assert.deepEqual(executions, ['unknown'])
          assert.equal(restored.calls[0].messages.filter(message => message.role === 'user' && message.name !== 'runtime-context').length, 1)
          assert.equal(restored.calls[0].messages.filter(message => message.role === 'assistant').length, 1)
          assert.deepEqual(restored.calls[0].messages.find(message => message.role === 'assistant')?.provider_state, continuity)
          assert.equal(restored.calls[0].messages.find(message => message.role === 'assistant')?.reasoning_content, 'Original reasoning')
          restored.calls[0].resolve(done())
          await waitFor(() => restored.facts.length === 1)
          const reply = (await restored.sessions.getHistory(id, { shallow: true })).messages.filter(message => message.role === 'assistant').at(-1)!
          assert.equal(hasNoAdmittedUserInput(reply.responseContext), false)
        } finally { await restored.sessions.stop() }
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: failed continuations append one diagnostic per failure without replaying input`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-repeat-continue'
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        const before = await Array.fromAsync(store.readSessionLog(physicalSessionId(f.sessions.getSessionState(id)!)))
        const diagnostics: ChatMessage[] = []
        const eventTags = new Set<string>()
        for (let attempt = 0; attempt < 3; attempt++) {
          f.calls[attempt].reject(new Error('Synthetic API failure'))
          await waitFor(() => !!f.sessions.getSessionRecovery(id))
          const recovery = f.sessions.getSessionRecovery(id)!
          assert.equal((await post(f.app, id, 'resume', { recoveryId: recovery.id })).status, 202)
          await waitFor(() => f.calls.length === attempt + 2)
          const messages = f.calls[attempt + 1].messages
          const diagnostic = messages.at(-1)!
          assert(isRuntimeContextEvent(diagnostic) && Array.isArray(diagnostic.content))
          const [tag, payload] = diagnostic.content
          assert(tag?.type === 'text' && payload?.type === 'text')
          assert.match(tag.text, /type="runtime-context-provider-failure"/)
          assert.match(payload.text, /Synthetic API failure/)
          eventTags.add(tag.text)
          assert.equal(eventTags.size, attempt + 1, 'Each failure has its own event ID')
          diagnostics.push(diagnostic)
          assert.deepEqual(messages, [...f.calls[0].messages, ...diagnostics])
          const records = await Array.fromAsync(store.readSessionLog(physicalSessionId(f.sessions.getSessionState(id)!)))
          assert.deepEqual(records.filter(record => record.type !== 'model_usage'), [...before, ...diagnostics])
          const usage = records.filter(record => record.type === 'model_usage')
          assert.equal(usage.length, attempt + 1, 'Each failed call records its unknown usage once')
          assert.equal(new Set(usage.map(record => record.id)).size, usage.length)
          for (const record of usage) {
            assert.equal(record.sessionId, id)
            assert.equal(record.usage, null)
          }
        }
        f.calls[3].resolve(done())
        await waitFor(() => f.facts.length === 4)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: Stop preserves a finishing tool result and Continue runs the unstarted next group`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-pending-group'
      const release = Promise.withResolvers<string>()
      const executed: string[] = []
      f.tools.register({ name: 'fixture_wait', description: '', parameters: { type: 'object', properties: {} },
        execute: async (_args, context) => { executed.push(context.toolCallId!); return release.promise } })
      f.tools.register({ name: 'fixture_read', description: '', parameters: { type: 'object', properties: {} }, readonly: true,
        execute: async (_args, context) => { executed.push(context.toolCallId!); return 'Read receipt' } })
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].resolve({ content: null, toolCalls: [
          { id: 'first', name: 'fixture_wait', arguments: {} },
          { id: 'second', name: 'fixture_read', arguments: {} },
        ] })
        await waitFor(() => executed.length === 1)
        await post(f.app, id, 'cancel', { requestId: 'original' })
        release.resolve('Committed receipt after cancellation')
        await waitFor(() => !!f.sessions.getSessionRecovery(id))
        const records = await Array.fromAsync(store.readSessionLog(physicalSessionId(f.sessions.getSessionState(id)!)))
        assert.deepEqual(records.filter(record => record.role === 'tool').map(record => [record.tool_call_id, record.content]),
          [['first', 'Committed receipt after cancellation']])
        const recovery = f.sessions.getSessionRecovery(id)!
        assert.equal((await post(f.app, id, 'resume', { recoveryId: recovery.id, acknowledgeToolReplay: true })).status, 202)
        await waitFor(() => f.calls.length === 2)
        assert.deepEqual(executed, ['first', 'second'])
        assert.deepEqual(f.calls[1].messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message.content]),
          [['first', 'Committed receipt after cancellation'], ['second', 'Read receipt']])
        assert.equal(f.calls[1].messages.filter(message => message.role === 'user' && message.name !== 'runtime-context').length, 1)
        f.calls[1].resolve(done())
        await waitFor(() => f.facts.length === 2)
      } finally { release.resolve('cleanup'); await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: an aborted tool with no result remains pending for Continue`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-aborted-tool'
      const executions: string[] = []
      f.tools.register({ name: 'fixture_abort', description: '', parameters: { type: 'object', properties: {} },
        execute: async (_args, context) => {
          executions.push(context.toolCallId!)
          if (executions.length > 1) return 'Resumed real result'
          await delay(60_000, undefined, { signal: context.signal })
          throw new Error('Fixture should have been cancelled')
        } })
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].resolve({ content: null, toolCalls: [{ id: 'original-call', name: 'fixture_abort', arguments: {} }] })
        await waitFor(() => executions.length === 1)
        await post(f.app, id, 'cancel', { requestId: 'original' })
        await waitFor(() => !!f.sessions.getSessionRecovery(id))
        const records = await Array.fromAsync(store.readSessionLog(physicalSessionId(f.sessions.getSessionState(id)!)))
        assert.equal(records.filter(record => record.role === 'tool').length, 0, 'Cancellation must not fabricate a tool result')
        const recovery = f.sessions.getSessionRecovery(id)!
        assert.equal(recovery.pendingToolCalls, 1)
        assert.equal((await post(f.app, id, 'resume', { recoveryId: recovery.id })).status, 409)
        assert.deepEqual(executions, ['original-call'])
        await post(f.app, id, 'resume', { recoveryId: recovery.id, acknowledgeToolReplay: true })
        await waitFor(() => f.calls.length === 2)
        assert.deepEqual(executions, ['original-call', 'original-call'])
        assert.deepEqual(f.calls[1].messages.filter(message => message.name !== 'runtime-context').map(message => message.role), ['system', 'user', 'assistant', 'tool'])
        assert.equal(f.calls[1].messages.at(-1)?.content, 'Resumed real result')
        f.calls[1].resolve(done())
        await waitFor(() => f.facts.length === 2)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: a completed parallel result is durable while a sibling is still running`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-parallel-results'
      const release = Promise.withResolvers<string>()
      let executions = 0
      f.tools.register({ name: 'fixture_parallel', description: '', parameters: { type: 'object', properties: {} }, readonly: true,
        execute: async (_args, context) => {
          executions++
          return context.toolCallId === 'slow' ? release.promise : 'Fast committed receipt'
        } })
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('original'))
        await waitFor(() => f.calls.length === 1)
        f.calls[0].resolve({ content: null, toolCalls: [
          { id: 'slow', name: 'fixture_parallel', arguments: {} },
          { id: 'fast', name: 'fixture_parallel', arguments: {} },
        ] })
        await waitFor(() => f.toolResults.includes('fast'))
        assert.equal(executions, 2)
        const records = await Array.fromAsync(store.readSessionLog(physicalSessionId(f.sessions.getSessionState(id)!)))
        assert.deepEqual(records.filter(record => record.role === 'tool').map(record => record.tool_call_id), ['fast'])
        await post(f.app, id, 'cancel', { requestId: 'original' })
        release.resolve('Slow committed receipt')
        await waitFor(() => !!f.sessions.getSessionRecovery(id))
        const recovery = f.sessions.getSessionRecovery(id)!
        await post(f.app, id, 'resume', { recoveryId: recovery.id })
        await waitFor(() => f.calls.length === 2)
        assert.equal(executions, 2)
        assert.deepEqual(f.calls[1].messages.filter(message => message.role === 'tool').map(message => message.tool_call_id), ['fast', 'slow'])
        f.calls[1].resolve(done())
        await waitFor(() => f.facts.length === 2)
      } finally { release.resolve('cleanup'); await f.sessions.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: queued successor consumes its own input and suppresses stale recovery`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const id = 'web:chat-queue'
      try {
        await f.sessions.start()
        await f.sessions.deliver(id, input('first'))
        await waitFor(() => f.calls.length === 1)
        await f.sessions.deliver(id, input('queued'))
        await post(f.app, id, 'cancel', { requestId: 'first' })
        await waitFor(() => f.calls.length === 2)
        assert.equal(f.sessions.getSessionRecovery(id), undefined)
        assert.equal((await post(f.app, id, 'resume', { recoveryId: f.facts[0].turnId })).status, 409)
        assert.equal(f.calls[1].signal.aborted, false)
        f.calls[1].resolve(done())
        await waitFor(() => f.facts.length === 2)
        assert.equal(f.facts[1].inputId, 'queued')
        assert.equal(f.calls.length, 2)
        assert.equal(f.sessions.getSessionRecovery(id), undefined)
      } finally { await f.sessions.stop(); store.close?.() }
    })
  })
}

test('prepareSessionRecovery skips reading transcripts for settled completed sessions without stale recovery', async () => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const id = 'web:chat-settled-completed'
    await seed(store, id, { mode: 'session', executionStatus: 'completed' }, [
      { role: 'user', content: 'Done' },
      { role: 'assistant', content: 'Finished' },
    ])
    let reads = 0
    const spyStore: SessionStore = new Proxy(store, {
      get(target, prop) {
        if (prop === 'readSessionLog') {
          return (...args: Parameters<SessionStore['readSessionLog']>) => {
            reads++
            return target.readSessionLog(...args)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const f = fixture(workspace, spyStore)
    try {
      await f.sessions.start()
      assert.equal(reads, 0, 'Completed sessions without recovery metadata must not trigger full log scans at startup')
      assert.equal(f.sessions.getSessionRecovery(id), undefined)
    } finally { await f.sessions.stop() }
  })
})
