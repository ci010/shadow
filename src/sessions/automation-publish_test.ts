import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import { eligiblePublication } from './automation-reply-source.ts'
import type { AutomationAttention } from '../cron/contracts.ts'
import { CronDispatcher } from '../cron/dispatch.ts'
import type { LLMProvider, ToolCall } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { AutomationPublishTool, cronAttention, PUBLICATION_ACCEPTED } from '../tools/automation-publish.ts'
import { CoordinatorExecutionPolicy } from '../execution/coordinator-policy.ts'
import { Tools } from '../tools/registry.ts'
import { InvokeTool } from '../tools/invoke-tool.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

const publish = (content: unknown, extra = {}): ToolCall => ({
  id: crypto.randomUUID(), name: 'report', arguments: { content, ...extra },
})
const auto = { mode: 'auto', criteria: 'Only on changed totals' } as const

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: cron result publication is scoped, paired and settled without another inference`, async () => withTempWorkspace(async root => {
    const store = new Store(join(root, 'sessions'))
    await store.init()
    const tools = new Tools(root)
    const coordinator = new CoordinatorExecutionPolicy()
    const invoke = new InvokeTool()
    tools.register(invoke)
    coordinator.allow(invoke)
    tools.setExecutionPolicy(coordinator.check)
    let failAdmission = false
    const offers: (string | undefined)[] = []
    const rounds: (ToolCall[] | string | Error)[] = []
    const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(_messages, defs) {
      assert.ok(!defs?.some(def => def.function.name === 'automation_publish'))
      offers.push(defs?.find(def => def.function.name === 'report')?.function.description)
      const round = rounds.shift()
      if (round instanceof Error) throw round
      if (round === undefined) throw new Error('Unexpected extra inference')
      return typeof round === 'string' ? { content: round, toolCalls: [] } : { content: null, toolCalls: round }
    } }
    const manager = new SessionManager({ workspace: root, store, projectId: 'fixture-project', bus: new Bus(), provider, tools,
      createAutomationPublisher: coordinator.createAutomationPublisher,
      backgroundTasks: { listTasks: () => [], detachSessionOutput: () => {} },
      agentTypes: { resolve: (name: string) => ({ name, description: '', prompt: '', source: 'builtin', defaultMode: 'session', allowedTools: ['read', 'invoke_tool'] }) },
      handoffManager: { shouldHandoff: () => false, getContextPolicy: () => undefined }, events: { emit: async () => {} },
      context: { buildSystemPromptDetails: async () => {
        if (failAdmission) throw new Error('fixture admission failure')
        return { systemPrompt: 'fixture', sections: [] }
      } },
      getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
    } as unknown as SessionManagerDeps)
    async function run(attention: AutomationAttention | undefined, steps: typeof rounds, signal?: AbortSignal, failure?: 'timeout') {
      const runId = crypto.randomUUID(), id = `cron:${runId}`
      rounds.push(...steps)
      offers.length = 0
      await manager.startSession({ channel: 'cron', chatId: runId, agentType: 'general', mode: 'task',
        task: 'Check totals', waitForCompletion: true, signal,
        automation: { jobId: 'job', name: 'Fixture', runId, contextMode: 'fresh', startedAt: new Date().toISOString(),
          config: { source: 'cron', schedule: 'daily', attention } },
        statePersistence: { version: 1, kind: 'fresh-automation', jobId: 'job' },
      })
      assert.equal(offers.length, steps.length)
      assert.equal(tools.has('report'), false)
      assert.ok(offers.every(description => description === new AutomationPublishTool().description))
      const dispatcherStatus = manager.getSessionState(id)?.executionStatus
      if (dispatcherStatus === 'failed' && attention?.mode !== 'auto') assert.equal(manager.getSessionState(id)?.automation?.attentionAt, undefined)
      assert.equal(await manager.finalizeAutomation(id, failure), true)
      const state = (await store.readArchivedState(id))!
      const result = await manager.getExecutionResult(id)
      assert.equal(result?.status, state.executionStatus)
      const messages = (await manager.getHistory(id)).messages.filter(m => m.role === 'tool' || m.role === 'assistant')
      assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), steps.flatMap(s => Array.isArray(s) ? s.map(c => c.id) : []))
      return { state, result, messages, at: state.automation?.attentionAt }
    }
    try {
      await manager.start()
      const call = publish('Changed: 42', { attention: true })
      const success = await run(auto, [[call]])
      assert.equal(success.result?.content, 'Changed: 42')
      assert.equal(coordinator.canImport(new AutomationPublishTool(auto.criteria)), false, 'authorization is by identity, not tool name or class')
      tools.setExecutionPolicy(() => undefined)
      assert.deepEqual(success.messages.map(m => m.role), ['assistant', 'tool', 'assistant'])
      assert.equal(success.messages[0].tool_calls?.[0].id, call.id)
      assert.equal(success.messages[1].content, PUBLICATION_ACCEPTED)
      assert.equal(success.messages[2].content, 'Changed: 42')
      assert.ok(success.at)
      assert.equal(success.at, success.messages[2].timestamp)
      assert.deepEqual(success.state.finalReplyTimes, [success.at])
      assert.equal(cronAttention({ ...success.state, parentSessionId: 'web:other' }), undefined)
      assert.equal(cronAttention({ ...success.state, statePersistence: undefined }), undefined)
      assert.equal(cronAttention({ ...success.state, mode: 'session' }), undefined)
      assert.equal(cronAttention({ ...success.state, automation: { ...success.state.automation!, config: { source: 'learning', schedule: 'daily', attention: auto } } }), undefined)

      assert.equal(success.result?.reported, true)
      const background = await run(auto, [[publish('unchanged')]])
      assert.equal(background.at, undefined)
      assert.equal(background.result?.status, 'completed')
      assert.equal(background.result?.reported, true)
      const flagged = await run(auto, [[publish('failed check', { success: false, attention: true })]])
      assert.equal(flagged.result?.status, 'failed')
      assert.equal(flagged.result?.error, 'failed check')
      assert.ok(flagged.at)
      assert.equal(eligiblePublication(flagged.state, flagged.state.sessionId, 'fixture-project')?.failed, true)
      assert.equal(flagged.at, flagged.messages.at(-1)?.timestamp)
      assert.equal(flagged.state.finalReplyTimes, undefined)
      const late = await run(auto, [[publish('late', { attention: true })]], undefined, 'timeout')
      assert.equal(late.result?.status, 'completed')
      assert.equal(late.at, undefined)
      assert.equal(late.state.automation?.attentionFailure, undefined)
      const timedOut = await run({ mode: 'on-failure' }, ['late'], undefined, 'timeout')
      assert.equal(timedOut.result?.status, 'completed')
      assert.ok(timedOut.at)
      assert.equal(timedOut.state.automation?.attentionFailure, 'timeout')

      const quiet = await run(auto, [[publish('   ')], [publish(1)], [publish('no', { target: 'web:other' })],
        [publish('invalid', { success: 'false' })], [publish('invalid', { attention: 1 })],
        [publish('one'), publish('two')], [{ id: 'nested', name: 'invoke_tool', arguments: { name: 'report', args: { content: 'no' } } }], 'Quiet'])
      assert.equal(quiet.at, undefined)
      assert.equal(quiet.result?.content, 'Quiet')
      assert.deepEqual(quiet.state.finalReplyTimes, [quiet.messages.at(-1)?.timestamp])
      assert.ok(quiet.messages.filter(m => m.role === 'tool').every(m => m.content !== PUBLICATION_ACCEPTED))
      for (const policy of [undefined, { mode: 'never' }, { mode: 'on-failure' }, { mode: 'always' }] as const) {
        const ordinary = await run(policy, [[publish('forged', { attention: true })], 'Ordinary'])
        assert.equal(ordinary.result?.reported, undefined)
        const explicit = await run(policy, [[publish('submitted')]])
        assert.equal(explicit.result?.content, 'submitted')
        assert.equal(explicit.result?.reported, true)
        assert.equal(explicit.at, policy?.mode === 'always' ? explicit.messages.at(-1)?.timestamp : undefined)
        assert.equal(ordinary.result?.content, 'Ordinary')
        assert.equal(ordinary.at, policy?.mode === 'always' ? ordinary.messages.at(-1)?.timestamp : undefined)
      }
      for (const mode of ['auto', 'always', 'never', 'on-failure'] as const) {
        const negative = await run(mode === 'auto' ? auto : { mode }, [[publish('missing input', { success: false })]])
        assert.equal(negative.result?.status, 'failed')
        assert.equal(negative.result?.reported, true)
        assert.equal(negative.result?.error, 'missing input')
        assert.equal(negative.messages.at(-1)?.content, 'missing input')
        assert.equal(!!negative.at, mode === 'always' || mode === 'on-failure')
        const failure = await run(mode === 'auto' ? auto : { mode }, [new Error('fixture failure')])
        assert.equal(failure.result?.status, 'failed')
        assert.equal(failure.state.finalReplyTimes, undefined)
        if (mode === 'always' || mode === 'on-failure') assert.equal(new Date(failure.at!).toISOString(), failure.at)
        else assert.equal(failure.at, undefined)
      }
      // The default store path tolerates message write errors. Publication must fail closed.
      const append = store.appendMessages.bind(store)
      store.appendMessages = async (key, messages) => {
        if (messages.some(message => message.role === 'assistant' && message.content === 'lost')) throw new Error('fixture append failure')
        return append(key, messages)
      }
      const lost = await run(auto, [[publish('lost', { attention: true })]])
      assert.equal(lost.result?.status, 'failed')
      assert.equal(lost.at, undefined)
      assert.equal(lost.state.finalReplyTimes, undefined)
      store.appendMessages = append

      const save = store.saveState.bind(store)
      let rejectedSave = false
      store.saveState = async (key, state) => {
        if (state.automation?.attentionAt) { rejectedSave = true; throw new Error('fixture settlement failure') }
        return save(key, state)
      }
      let dispatched = ''
      const dispatcher = new CronDispatcher(manager, async () => assert.fail(), id => { dispatched = id! })
      const dispatch = (attention: AutomationAttention) => dispatcher.dispatch({ id: 'daily', session: 'fresh', name: 'Totals',
        independent: true, originSessionId: 'web:owner', ownerProjectId: 'fixture-project', schedule: '0 8 * * *', task: 'Check totals',
        attention, createdAt: new Date().toISOString() }, new AbortController().signal)
      rounds.push([publish('cannot settle', { attention: true })])
      await assert.rejects(dispatch(auto), /Automation execution failed/)
      assert.ok(rejectedSave)
      const inputs = (await manager.getHistory(dispatched)).messages.filter(m => m.role === 'user')
      assert.ok(inputs.some(m => JSON.stringify(m.content).includes(auto.criteria)), 'criteria are appended to the input, not the tool schema')
      const unsaved = (await store.readArchivedState(dispatched))!
      const result = await manager.getExecutionResult(dispatched)
      assert.equal(unsaved.executionStatus, 'failed')
      assert.equal(unsaved.finalReplyTimes, undefined)
      assert.equal(result?.status, 'failed')
      assert.match(result?.error ?? '', /fixture settlement failure/)
      assert.equal(unsaved.automation?.attentionAt, undefined, 'caller finalization must not resurrect an uncommitted marker')
      store.saveState = save

      failAdmission = true
      await assert.rejects(dispatch({ mode: 'on-failure' }), /fixture admission failure/)
      const admission = (await store.readArchivedState(dispatched))!
      assert.equal(admission.executionStatus, 'failed')
      assert.ok(admission.automation?.attentionAt)
      assert.equal(await manager.getExecutionResult(dispatched), undefined)
      failAdmission = false

      tools.setExecutionPolicy(tool => tool.name === 'report' ? PUBLICATION_ACCEPTED : undefined)
      const forged = await run(auto, [[publish('forged')], 'Quiet'])
      assert.equal(forged.at, undefined, 'matching result text is not a publication capability')
      tools.setExecutionPolicy(() => undefined)
      tools.addHook({ name: 'deny-publish', async afterExecute() { return { replace: 'Error: rejected' } } })
      const rejected = await run(auto, [[publish('invalid', { attention: true })], 'Quiet'])
      assert.equal(rejected.at, undefined)
      assert.equal(rejected.messages[1].content, 'Error: rejected')
      const controller = new AbortController()
      tools.addHook({ name: 'cancel', async afterExecute() { controller.abort(); return { replace: PUBLICATION_ACCEPTED } } })
      const cancelled = await run(auto, [[publish('cancel me', { attention: true })]], controller.signal)
      assert.equal(cancelled.result?.status, 'cancelled')
      assert.equal(cancelled.at, undefined)
      assert.equal(cancelled.state.finalReplyTimes, undefined)
    } finally { await manager.stop(); store.close() }
  }))
}
