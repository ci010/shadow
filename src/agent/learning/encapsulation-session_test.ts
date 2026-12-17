import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { BaseSession } from '../../sessions/base-session.ts'
import { JsonlSessionStore } from '../../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../../sessions/session-store-sqlite.ts'
import type { SessionStore } from '../../sessions/session-store.ts'
import { Bus } from '../../bus/bus.ts'
import type { LLMProvider } from '../../providers/provider.ts'
import { Tools, SessionTools } from '../../tools/registry.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { LEARNING_LIMITS } from './pipelines.ts'
import { LEARNING_RECEIPT_RECORDED } from './receipt.ts'

class FixtureSession extends BaseSession {
  run() {
    return this.processInput({ kind: 'message', id: 'synthetic', content: 'Synthetic only', timestamp: new Date().toISOString(), policy: 'queue',
      source: { kind: 'user', sender: { channel: 'cron', chatId: 'boundary', senderId: 'fixture', messageId: 'synthetic' } } },
    { model: 'fixture', contextWindow: 128_000, temperature: 0 }, new AbortController().signal)
  }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: penultimate encapsulation request cannot spend the saving opportunity on checks`, async () => withTempWorkspace(async workspace => {
    const store: SessionStore = new Store(join(workspace, 'sessions'))
    await store.init()
    try {
      const base = new Tools(workspace), executed: string[] = [], offered: string[][] = []
      for (const name of ['read', 'learned_skill', 'learning_memory', 'learning_result']) {
        base.register({ name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true },
          async execute(args) { executed.push(String(args.action ?? name)); return name === 'learning_result' ? LEARNING_RECEIPT_RECORDED : 'ok' } })
      }
      const tools = new SessionTools(base, workspace)
      tools.setTrustedLimits(LEARNING_LIMITS.encapsulator)
      const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(_messages, definitions) {
        const round = offered.push(definitions.map(def => def.function.name).sort())
        const calls = round < 7 ? ['read'] : round === 7 ? ['check', 'save'] : ['learning_result']
        return { content: null, toolCalls: calls.map(action => ({ id: `${action}-${round}`, name: round === 7 ? 'learned_skill' : action, arguments: { action } })) }
      } }
      const sessionId = 'cron:boundary'
      const session = new FixtureSession(workspace, sessionId, { sessionId, segmentIndex: 0, mode: 'task', agentType: 'encapsulator',
        automation: { jobId: 'learning:encapsulator', name: 'Encapsulation', runId: 'fixture', startedAt: new Date().toISOString(), contextMode: 'fresh', config: { source: 'learning', schedule: 'manual' } } },
      [], provider, tools, new Bus(), store)
      await session.run()
      assert.equal(offered.length, 8)
      assert.deepEqual(offered[6], ['learned_skill', 'learning_memory', 'learning_result'])
      assert.deepEqual(offered[7], ['learning_result'])
      assert.deepEqual(executed, [...Array(6).fill('read'), 'save', 'learning_result'])
    } finally { store.close?.() }
  }))
}
