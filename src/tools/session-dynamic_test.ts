import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TopicService, type TopicServiceOptions } from '../sessions/topics.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { SessionCreateTool } from './session.ts'
import { ImportTool } from './load-tool.ts'
import { InvokeTool } from './invoke-tool.ts'
import { Tools, SessionTools } from './registry.ts'
import { requireToolText } from './tool.ts'
import type { ExecutionContext } from './context.ts'

test('session_create lazy invocation preserves local, remote and execution-mode boundaries', async () => {
  const states = new Map<string, SessionState>([['web:actor', {
    sessionId: 'web:actor', projectId: 'p', segmentIndex: 0, mode: 'session',
  }]])
  const sessions: TopicServiceOptions['sessions'] = {
    getSessionState: id => states.get(id) ?? null,
    getSessionInferenceDefaults: () => ({ model: 'project', reasoningEffort: undefined, contextWindow: 32000, thinking: undefined }),
    assertFolderAccess: id => { assert(states.has(id)) },
    assertInitiativeAccess() {},
    async validateExecutionInference() {},
    async updateConversationMetadata() {},
    async buildSession(id, _parent, fields) {
      states.set(id, { sessionId: id, projectId: 'p', segmentIndex: 0, ...fields })
    },
    async deliver() { throw new Error('No kickoff requested') },
  }
  const service = new TopicService({
    projectId: 'p', sessions, listStates: async () => [...states.values()],
    resolveAgent: () => ({ defaultMode: 'session' }), changed() {},
    folders: {
      list: () => [], acquireAccess: () => () => {},
      async register() { throw new Error('Must not register on Main') },
      async requireAvailable() { throw new Error('No folder requested') },
    },
  })
  const base = new Tools(process.cwd())
  const importer = new ImportTool(new Map(), process.cwd())
  importer.registerBuiltin('session_create', new SessionCreateTool(service))
  base.register(new InvokeTool(importer))
  const tools = new SessionTools(base, process.cwd())
  const dynamicContext = {
    projectId: 'p', sessionId: 'web:actor', signal: new AbortController().signal,
    tools, remoteWorkdir: { nodeId: 'child' },
  } as ExecutionContext
  assert(!tools.names().includes('session_create'))
  assert.equal(importer.canInvokeFromRemote('session_create'), true)
  const invoke = async (args: Record<string, unknown>, ctx = dynamicContext) =>
    requireToolText(await tools.execute('invoke_tool', { name: 'session_create', args }, ctx))
  const created = JSON.parse(await invoke({ topic: 'Lazy peer', model: 'synthetic', effort: 'low' }))
  assert.deepEqual(states.get(created.sessionId)?.config, { model: 'synthetic', reasoningEffort: 'low' })
  assert(tools.hasDynamic('session_create'))
  assert(!tools.names().includes('session_create'))
  const local = JSON.parse(await invoke({ topic: 'Local peer' }, { ...dynamicContext, remoteWorkdir: undefined }))
  assert.equal(states.get(local.sessionId)?.config, undefined)
  assert.deepEqual([created.model, created.effort], ['synthetic', 'low'])
  assert.deepEqual([local.model, local.effort], ['project', null])
  const taskTools = new SessionTools(base, process.cwd())
  taskTools.setExecutionScope('task', ['call'])
  assert.match(await invoke({ topic: 'Not a peer' }, { ...dynamicContext, tools: taskTools }), /unavailable in task mode|not available/)
  assert.match(await invoke({ topic: 'Invalid', effort: 'invalid' }), /effort/)
  const denied = new SessionTools(base, process.cwd(), undefined, ['session_create'])
  assert.match(await invoke({ topic: 'Denied' }, { ...dynamicContext, tools: denied }), /not available|could not be imported/)
  tools.resetDynamic()
  await importer.updateMcpServers([{ name: 'session_create', transport: 'stdio', command: 'must-not-run' }])
  assert.equal(importer.canInvokeFromRemote('session_create'), false)
  assert.match(await invoke({ topic: 'Shadowed' }), /remote workdirs support only built-in/)
  await importer.updateMcpServers([])
  assert.equal(importer.canInvokeFromRemote('session_create'), true)
})
