import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { BaseSession } from '../../sessions/base-session.ts'
import { JsonlSessionStore } from '../../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../../sessions/session-store-sqlite.ts'
import type { SessionStore } from '../../sessions/session-store.ts'
import { Bus } from '../../bus/bus.ts'
import type { LLMProvider } from '../../providers/provider.ts'
import { progressLimits, Tools, SessionTools } from '../../tools/registry.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { LEARNING_LIMITS } from './pipelines.ts'
import { LEARNING_RECEIPT_RECORDED } from './receipt.ts'

class FixtureSession extends BaseSession {
  run(channel = 'cron') {
    return this.processInput({ kind: 'message', id: 'synthetic', content: 'Synthetic only', timestamp: new Date().toISOString(), policy: 'queue',
      source: { kind: 'user', sender: { channel, chatId: 'boundary', senderId: 'fixture', messageId: 'synthetic' } } },
    { model: 'fixture', contextWindow: 128_000, temperature: 0 }, new AbortController().signal)
  }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: encapsulation progresses beyond eight rounds, repeated reads narrow to save then receipt`, async () => withTempWorkspace(async workspace => {
    const store: SessionStore = new Store(join(workspace, 'sessions'))
    await store.init()
    try {
      const base = new Tools(workspace), executed: string[] = [], offered: string[][] = []
      for (const name of ['read', 'learned_skill', 'learning_memory', 'learning_result']) {
        base.register({ name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true },
          async execute(args) { executed.push(String(args.action ?? name)); return name === 'learning_result' ? LEARNING_RECEIPT_RECORDED : 'ok' } })
      }
      const tools = new SessionTools(base, workspace)
      const stalls: string[] = []
      tools.setTrustedLimits({ ...LEARNING_LIMITS.encapsulator, onStall: reason => stalls.push(reason) })
      const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(_messages, definitions) {
        const round = offered.push(definitions.map(def => def.function.name).sort())
        const calls = round < 14 ? ['read'] : round === 14 ? ['check', 'save'] : ['learning_result']
        return { content: null, toolCalls: calls.map(action => ({ id: `${action}-${round}`, name: round === 14 ? 'learned_skill' : action,
          arguments: { action, offset: Math.min(round, 10) } })) }
      } }
      const sessionId = 'cron:boundary'
      const session = new FixtureSession(workspace, sessionId, { sessionId, segmentIndex: 0, mode: 'task', agentType: 'encapsulator',
        automation: { jobId: 'learning:encapsulator', name: 'Encapsulation', runId: 'fixture', startedAt: new Date().toISOString(), contextMode: 'fresh', config: { source: 'learning', schedule: 'manual' } } },
      [], provider, tools, new Bus(), store)
      await session.run()
      assert.equal(offered.length, 15)
      assert.deepEqual(stalls, ['repeated'])
      assert.deepEqual(offered[13], ['learned_skill', 'learning_memory', 'learning_result'])
      assert.deepEqual(offered[14], ['learning_result'])
      assert.deepEqual(executed, [...Array(13).fill('read'), 'save', 'learning_result'])
    } finally { store.close?.() }
  }))
}

for (const finishes of [true, false]) {
  test(`organizer: changing evidence passes eight rounds, varied failures narrow to patch and bounded finish (${finishes})`, async () => withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    try {
      const base = new Tools(workspace), offered: string[][] = [], stalls: string[] = []
      const names = ['organization_read', 'organization_patch', 'organization_finish']
      let reads = 0, patches = 0, receipts = 0
      for (const name of names) {
        base.register({ name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true },
          async execute() {
            if (name === 'organization_read') {
              if (++reads > 9) throw new Error(`bad read ${reads}`)
              return `revision ${reads}`
            }
            if (name === 'organization_patch') return `saved ${++patches}`
            if (++receipts === 1 || !finishes) throw new Error('rejected receipt')
            return JSON.stringify({ status: 'partial' })
          } })
      }
      const tools = new SessionTools(base, workspace)
      tools.setTrustedLimits({ ...progressLimits(names), onStall: reason => stalls.push(reason) })
      const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(_messages, definitions) {
        const round = offered.push(definitions.map(def => def.function.name).sort())
        const name = round <= 12 ? 'organization_read' : round === 13 ? 'organization_patch' : 'organization_finish'
        return { content: null, toolCalls: [{ id: String(round), name, arguments: round <= 9 ? {} : { offset: round } }] }
      } }
      const sessionId = 'work-organizer:boundary'
      const session = new FixtureSession(workspace, sessionId, { sessionId, segmentIndex: 0, mode: 'task', agentType: 'work-organizer' },
        [], provider, tools, new Bus(), store)
      const result = await session.run('work-organizer')
      assert(result)
      assert.equal(offered.length, 15)
      assert.equal(reads, 12)
      assert.equal(patches, 1)
      assert.equal(receipts, 2)
      assert.deepEqual(stalls, ['failed'])
      assert.deepEqual(offered.slice(12), [['organization_finish', 'organization_patch'], ['organization_finish'], ['organization_finish']])
      if (finishes) assert.equal(result.content, JSON.stringify({ status: 'partial' }))
      else assert.match(result.error ?? '', /no_progress:failed/)
    } finally { store.close?.() }
  }))
}

test('serialized cron limits cannot activate the host progress guard or widen explicit caps', () => {
  const tools = new SessionTools(new Tools('.'), '.')
  tools.setTrustedLimits(JSON.parse(JSON.stringify({ ...LEARNING_LIMITS.encapsulator, progressGuard: true, inferenceRequests: 4 })))
  assert.equal(tools.progress, undefined)
  assert.equal(tools.inferenceRequestLimit, 4)
})

test('the emergency deadline reaches both provider and active tool, without another inference', async t => withTempWorkspace(async workspace => {
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 30 * 60_000 ? deadline.signal : timeout(ms))
  const store = new JsonlSessionStore(join(workspace, 'sessions'))
  await store.init()
  try {
    let providerSignal: AbortSignal | undefined, toolSignal: AbortSignal | undefined, calls = 0
    const base = new Tools(workspace)
    base.register({ name: 'organization_read', description: 'fixture', parameters: { type: 'object', properties: {} },
      async execute(_args, context) {
        toolSignal = context.signal
        deadline.abort(new DOMException('fixture deadline', 'TimeoutError'))
        context.signal.throwIfAborted()
        return 'unreachable'
      } })
    const tools = new SessionTools(base, workspace)
    tools.setTrustedLimits(progressLimits(['organization_read', 'organization_patch', 'organization_finish']))
    const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(_messages, _definitions, options) {
      calls++
      providerSignal = options.signal
      return { content: null, toolCalls: [{ id: 'read', name: 'organization_read', arguments: {} }] }
    } }
    const sessionId = 'work-organizer:boundary'
    const session = new FixtureSession(workspace, sessionId, { sessionId, segmentIndex: 0, mode: 'task', agentType: 'work-organizer' },
      [], provider, tools, new Bus(), store)
    const result = await session.run('work-organizer')
    assert.equal(calls, 1)
    assert.equal(providerSignal?.aborted, true)
    assert.equal(toolSignal?.aborted, true)
    assert.match(result?.error ?? '', /fixture deadline/)
  } finally { store.close?.() }
}))

for (const scenario of ['receipt', 'text-only', 'custom-budget'] as const) {
  test(`early text after a save: ${scenario}`, async () => withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    try {
      const base = new Tools(workspace), offered: string[][] = [], executed: string[] = [], stalls: string[] = []
      for (const name of ['read', 'learned_skill', 'learning_result']) {
        base.register({ name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true },
          async execute() { executed.push(name); return name === 'learning_result' ? LEARNING_RECEIPT_RECORDED : 'saved' } })
      }
      const tools = new SessionTools(base, workspace)
      tools.setTrustedLimits(scenario === 'custom-budget'
        ? { allowedTools: LEARNING_LIMITS.encapsulator.allowedTools, inferenceRequests: 8, toolCalls: 24, argumentBytes: 192000 }
        : { ...LEARNING_LIMITS.encapsulator, onStall: reason => stalls.push(reason) })
      const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(_messages, definitions) {
        const round = offered.push(definitions.map(def => def.function.name).sort())
        if (round === 1) return { content: null, toolCalls: [{ id: 'save', name: 'learned_skill', arguments: { action: 'save' } }] }
        if (round === 3 && scenario === 'receipt') return { content: null, toolCalls: [{ id: 'finish', name: 'learning_result', arguments: {} }] }
        return { content: 'Done', toolCalls: [] }
      } }
      const sessionId = 'cron:boundary'
      const session = new FixtureSession(workspace, sessionId, { sessionId, segmentIndex: 0, mode: 'task', agentType: 'encapsulator',
        automation: { jobId: 'learning:encapsulator', name: 'Encapsulation', runId: 'fixture', startedAt: new Date().toISOString(), contextMode: 'fresh', config: { source: 'learning', schedule: 'manual' } } },
      [], provider, tools, new Bus(), store)
      const result = await session.run()
      assert(result)
      assert.deepEqual(stalls, [])
      assert.deepEqual(executed, scenario === 'receipt' ? ['learned_skill', 'learning_result'] : ['learned_skill'])
      if (scenario === 'custom-budget') {
        assert.equal(offered.length, 2)
        assert.equal(result.content, 'Done')
      } else {
        assert.deepEqual(offered[2], ['learned_skill', 'learning_result'])
        if (scenario === 'receipt') {
          assert.equal(offered.length, 3)
          assert.equal(result.content, LEARNING_RECEIPT_RECORDED)
        } else {
          assert.deepEqual(offered.slice(3), [['learning_result'], ['learning_result']])
          assert.match(result.error ?? '', /missing_receipt: no accepted learning_result/)
        }
      }
    } finally { store.close?.() }
  }))
}
