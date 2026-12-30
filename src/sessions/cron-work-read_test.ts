import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import { CronDispatcher } from '../cron/dispatch.ts'
import { InitiativeStore } from '../initiatives/store.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { InvokeTool } from '../tools/invoke-tool.ts'
import { ImportTool } from '../tools/load-tool.ts'
import { ReadTool } from '../tools/read.ts'
import { Tools } from '../tools/registry.ts'
import { createWorkTools } from '../tools/work-operations.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { createWorksHandler } from '../vfs/works.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { WorkAlignment } from './work-alignment.ts'

const projectId = 'fixture-project', originSessionId = 'web:owner'
for (const [label, ownership, readable] of [
  ['independent owner', { independent: true, ownerProjectId: projectId }, true],
  ['session-bound', { ownerProjectId: projectId }, false],
  ['foreign owner', { independent: true, ownerProjectId: 'other' }, false],
] as const) {
  test(`fresh general cron Work access: ${label}`, async () => withTempWorkspace(async root => {
    const store = new JsonlSessionStore(join(root, 'sessions'))
    await store.init()
    await store.saveState(originSessionId, { sessionId: originSessionId, projectId, segmentIndex: 0, mode: 'session' })
    const works = new InitiativeStore(root, { isSessionKnown: id => id === originSessionId })
    const tools = new Tools(root), vfs = new VirtualFs(), importer = new ImportTool(new Map(), root)
    let path = '', key = '', called = false
    const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat() {
      if (called) return { content: 'Done', toolCalls: [] }
      called = true
      return { content: null, toolCalls: [
        { id: 'read', name: 'read', arguments: { path } },
        { id: 'update', name: 'invoke_tool', arguments: { name: 'work_update', args: { key, version: 1, summary: 'Forbidden' } } },
      ] }
    } }
    const manager = new SessionManager({ workspace: root, store, projectId, bus: new Bus(), provider, tools,
      backgroundTasks: { listTasks: () => [], detachSessionOutput: () => {} },
      agentTypes: { resolve: (name: string) => ({ name, description: '', prompt: '', source: 'builtin', defaultMode: 'session' }) },
      handoffManager: { shouldHandoff: () => false, getContextPolicy: () => undefined }, events: { emit: async () => {} },
      context: { buildSystemPromptDetails: async () => ({ systemPrompt: 'fixture', sections: [] }) },
      getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
    } as unknown as SessionManagerDeps)
    const alignment = manager.alignment = new WorkAlignment(works, {
      projectId, state: id => manager.getSessionState(id), changed: async () => {},
    })
    const handler = createWorksHandler(alignment)
    vfs.mount('v:works', 'Work', handler.read, handler.list)
    for (const tool of createWorkTools(alignment)) importer.registerBuiltin(tool.name, tool)
    tools.register(new ReadTool(root, vfs))
    tools.register(new InvokeTool(importer))
    try {
      await manager.start()
      await alignment.execute({ kind: 'session', sessionId: originSessionId }, 'create', undefined, undefined,
        { title: 'Fixture', definition: 'Synthetic goal' })
      key = works.workRecords()[0].key
      path = `v:works/keys/${encodeURIComponent(key)}/definition`
      const dispatcher = new CronDispatcher(manager, async () => assert.fail())
      const id = await dispatcher.dispatch({ id: 'daily', session: 'fresh', originSessionId, ...ownership,
        schedule: '0 8 * * *', task: 'Check Work', createdAt: new Date().toISOString() }, new AbortController().signal)
      const results = (await manager.getHistory(id)).messages.filter(m => m.role === 'tool')
      assert.deepEqual(results.map(m => m.tool_call_id), ['read', 'update'])
      assert.match(String(results[1].content), /error|unavailable|not available/i)
      assert.equal(alignment.get(key).sequence, 1)
      if (readable) assert.match(String(results[0].content), /Synthetic goal/)
      else {
        assert.match(String(results[0].content), /Work is unavailable/i)
        assert.doesNotMatch(String(results[0].content), /Synthetic goal/)
      }
    } finally { await manager.stop(); store.close(); works.close() }
  }))
}
