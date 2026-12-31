import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import type { LLMProvider, LLMResponse } from '../providers/provider.ts'
import { SessionManager, type SessionManagerDeps } from '../sessions/session-manager.ts'
import type { SessionStore } from '../sessions/session-store.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { Tools } from '../tools/registry.ts'
import { automationFailureKind, CronDispatcher } from './dispatch.ts'
import type { CronJob } from './service.ts'

const job: CronJob = { id: 'budget', createdAt: new Date().toISOString(), schedule: 'every 1h', session: 'fresh', task: 'fixture' }

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: fresh budgets narrow real calls and preserve role, trusted limits and cleanup`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const tools = new Tools(workspace)
      const invoked: string[] = []
      for (const name of ['read', 'write']) tools.register({ name, description: name, readonly: true,
        parameters: { type: 'object', properties: {} }, async execute() { invoked.push(name); return 'ok' } })
      let requests = 0, batch = 1, hold = false, cancelled = false
      let cancelParent: AbortController | undefined
      let expectedTools: string[]
      const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(_, defs, options) {
        requests++
        assert.deepEqual(defs?.map(def => def.function.name), expectedTools)
        if (hold) return new Promise<LLMResponse>((_, reject) => {
          const signal = options!.signal!
          signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason) }, { once: true })
          cancelParent?.abort(new Error('Automation cancelled'))
        })
        return { content: 'ok', toolCalls: requests === 1 ? Array.from({ length: batch }, (_, i) =>
          ({ id: `call-${i}`, name: 'read', arguments: {} })) : [] }
      } }
      const manager = new SessionManager({ workspace, store, tools, provider, projectId: 'fixture', bus: new Bus(),
        backgroundTasks: { listTasks: () => [], detachSessionOutput: () => {} },
        agentTypes: { resolve: (name: string) => ({ name, description: '', prompt: '', source: 'builtin', allowedTools: ['read'] }) },
        context: { buildSystemPromptDetails: async () => ({ systemPrompt: 'fixture', sections: [] }) },
        getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
      } as unknown as SessionManagerDeps)
      const dispatcher = new CronDispatcher(manager, async () => assert.fail('expected fresh'))
      let id = ''
      const run = (options: Partial<CronJob>, signal = new AbortController().signal) => {
        requests = invoked.length = 0
        expectedTools = options.executionLimits ? ['read'] : ['read', 'report']
        return dispatcher.dispatch({ ...job, ...options }, signal, job.task, accepted => { id = accepted })
      }
      try {
        await manager.start()
        await assert.rejects(run({ originSessionId: 'web:deleted' }), /origin session/)
        await run({ originSessionId: 'web:deleted', independent: true })
        assert.equal(requests, 2)
        await assert.rejects(run({ maxInferenceRequests: 1 }), error => automationFailureKind(error) === 'budget')
        assert.equal(requests, 1)
        assert.deepEqual(invoked, ['read'])
        assert.equal((await store.readArchivedState?.(id))?.executionStatus, 'failed')
        batch = 2
        await assert.rejects(run({ maxToolCalls: 1 }), /tool budget/)
        assert.equal(requests, 1)
        assert.deepEqual(invoked, ['read'])
        assert.equal((await manager.getHistory(id)).messages.filter(m => m.role === 'tool').length, 2)
        const executionLimits = { allowedTools: ['read'], inferenceRequests: 1, toolCalls: 1, argumentBytes: 100 }
        await assert.rejects(run({ maxToolCalls: 10, executionLimits }), /tool budget/)
        assert.deepEqual(invoked, ['read'])
        batch = 1
        await assert.rejects(run({ maxInferenceRequests: 10, executionLimits }), /inference request budget/)
        assert.equal(requests, 1)
        await assert.rejects(run({ maxToolCalls: 10, executionLimits: { ...executionLimits, argumentBytes: 1 } }), /tool budget/)
        assert.deepEqual(invoked, [])
        await run({ maxInferenceRequests: 2, maxToolCalls: 1, timeoutMs: 2_147_483_648 })
        assert.equal(requests, 2)
        hold = true
        const notify = { independent: true as const, originSessionId: 'web:owner', attention: { mode: 'on-failure' as const } }
        await assert.rejects(run({ ...notify, timeoutMs: 250 }), error => automationFailureKind(error) === 'timeout')
        assert.equal(cancelled, true)
        assert.equal(manager.getActiveSession(id), undefined)
        const timeout = await store.readArchivedState?.(id)
        assert.equal(timeout?.executionStatus, 'cancelled')
        assert.equal(timeout?.automation?.attentionFailure, 'timeout')
        assert.ok(timeout?.automation?.attentionAt)
        cancelParent = new AbortController()
        await assert.rejects(run({ ...notify, timeoutMs: 10_000 }, cancelParent.signal),
          error => automationFailureKind(error) === 'cancelled')
        const manual = await store.readArchivedState?.(id)
        assert.equal(manual?.executionStatus, 'cancelled')
        assert.equal(manual?.automation?.attentionAt, undefined)
        assert.equal(automationFailureKind(new Error('Automation tool budget exhausted')), 'failed')
      } finally { await manager.stop(); store.close?.() }
    })
  })
}
