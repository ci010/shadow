import assert from 'node:assert/strict'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { AutomationPublishTool } from '../tools/automation-publish.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { BaseSession } from './base-session.ts'
import type { SessionState, SessionStore } from './session-store.ts'

class ReportingSession extends BaseSession {
  turn(id: string) {
    return this.processInput({ id, kind: 'message', timestamp: new Date().toISOString(), policy: 'queue',
      source: { kind: 'session', sessionId: 'web:parent' }, content: 'assignment' },
    { model: 'fixture', contextWindow: 128000, temperature: 0 }, new AbortController().signal)
  }
}

test('report is a host-only direct capability, excluded from leaf snapshots and dynamic imports', () => {
  const base = new Tools('.')
  const tool = new AutomationPublishTool()
  base.register(tool)
  const tools = new SessionTools(base, '.', ['report', 'invoke_tool'])
  tools.setExecutionScope('task', ['call'])
  assert.equal(tools.has('report'), false)
  tools.enableAutomationPublish(new AutomationPublishTool())
  assert.equal(tools.has('report'), true)
  tools.registerDynamic(tool)
  assert.equal(tools.canUseDynamic('report'), false)
  assert.equal(tools.canUseDynamic('automation_publish'), false)
  assert.deepEqual(tools.activeDynamicTools(), [])
  const leaf = tools.snapshot()
  assert.equal(leaf.has('report'), false)
  leaf.setExecutionScope('call', [])
  leaf.enableAutomationPublish(tool)
  assert.equal(leaf.has('report'), false)
  const blocked = new SessionTools(base, '.', undefined, ['report'])
  blocked.setExecutionScope('task', ['call'])
  blocked.enableAutomationPublish(tool)
  assert.equal(blocked.has('report'), false)
})

test('persistent assignment accepts only an explicit report from its bound input', async () => withTempWorkspace(async root => {
  const store = { async saveState() {}, async appendRawEvents() {}, async appendMessages() {} } as unknown as SessionStore
  const state: SessionState = { sessionId: 'web:member', mode: 'session', segmentIndex: 0, teamParentSessionId: 'web:parent' }
  const tools = new SessionTools(new Tools(root), root)
  tools.setExecutionScope('session', ['task', 'call'])
  tools.enableAutomationPublish(new AutomationPublishTool())
  const rounds: (string | { content: string; success?: boolean })[] = []
  const offers: boolean[] = []
  const provider: LLMProvider = { name: 'fixture', listModels: () => [], chat: async (_messages, defs) => {
    offers.push(!!defs?.some(def => def.function.name === 'report'))
    const next = rounds.shift()
    assert.ok(next, 'unexpected extra inference')
    return typeof next === 'string' ? { content: next, toolCalls: [] } : { content: null,
      toolCalls: [{ id: crypto.randomUUID(), name: 'report', arguments: next }] }
  } }
  const session = new ReportingSession(root, state.sessionId, state, [], provider, tools, new Bus(), store)
  rounds.push({ content: 'forged' }, 'ordinary')
  assert.equal((await session.turn('ordinary'))?.content, 'ordinary')
  for (const inputId of ['missing', 'failure', 'success']) {
    state.team = { queue: [], history: [], active: {
      taskId: `team:${'a'.repeat(64)}`, inputId, activeRunId: inputId, creatorSessionId: 'web:parent', workerSessionId: state.sessionId,
      version: 1, revision: 0, reportedRunIds: [], submissions: [], status: 'working',
      workflow: { mode: 'parent', maxRounds: 1, criteria: '', assignment: 'assignment' },
    } }
    if (inputId === 'missing') {
      rounds.push({ content: 'forged' }, 'unrelated', 'not a submission')
      assert.equal((await session.turn('unrelated'))?.content, 'unrelated')
    } else rounds.push({ content: inputId, success: inputId === 'success' })
    const result = await session.turn(inputId)
    assert.equal(result?.status, inputId === 'success' ? 'completed' : 'failed')
    assert.equal(result?.reported, inputId === 'missing' ? undefined : true)
    if (inputId === 'failure') {
      assert.equal(result?.error, 'failure')
      assert.equal(state.recovery, undefined)
    }
    if (inputId === 'missing') assert.match(result?.error ?? '', /explicit report/)
  }
  assert.deepEqual(offers, Array(7).fill(true), 'the report schema is stable even on unrelated turns')
}))

test('delegate inherits old subagent policy and respects the execution-mode ceiling', () => {
  const base = new Tools('.')
  base.register({ name: 'delegate', description: 'fixture', parameters: { type: 'object', properties: {} }, async execute() { return 'ok' } })
  const tools = new SessionTools(base, '.', ['subagent'])
  tools.setExecutionScope('session', ['task', 'call'])
  assert.deepEqual(tools.getDefinitions().map(def => def.function.name), ['delegate'])
  tools.setExecutionScope('task', ['task', 'call'])
  assert.deepEqual(tools.getDefinitions(), [])
  assert.ok(tools.executionDenial('delegate', {}))
  assert.ok(tools.executionDenial('subagent', {}))
  const blocked = new SessionTools(base, '.', undefined, ['subagent'])
  blocked.setExecutionScope('session', ['task', 'call'])
  assert.equal(blocked.has('delegate'), false)
})

test('a failed task report ends inference once and keeps the reason in its turn receipt', async () => withTempWorkspace(async root => {
  const store = { async saveState() {}, async appendRawEvents() {}, async appendMessages() {} } as unknown as SessionStore
  const state: SessionState = { sessionId: 'web:worker', mode: 'task', segmentIndex: 0, parentSessionId: 'web:parent' }
  const tools = new SessionTools(new Tools(root), root)
  tools.setExecutionScope('task', ['call'])
  tools.enableAutomationPublish(new AutomationPublishTool())
  let count = 0
  const provider: LLMProvider = { name: 'fixture', listModels: () => [], chat: async () => {
    assert.equal(++count, 1)
    return { content: null, toolCalls: [{ id: crypto.randomUUID(), name: 'report', arguments: { content: 'no input', success: false } }] }
  } }
  const bus = new Bus()
  let finished = 0
  bus.on('session.turn.finished', fact => {
    finished++
    assert.equal(fact.status, 'failed')
    assert.equal(fact.reported, true)
    assert.equal(fact.error, 'no input')
  })
  const session = new ReportingSession(root, state.sessionId, state, [], provider, tools, bus, store)
  const result = await session.turn('assignment')
  assert.equal(result?.error, 'no input')
  assert.equal(state.executionStatus, 'failed')
  assert.equal(count, 1)
  assert.equal(finished, 1)
}))
