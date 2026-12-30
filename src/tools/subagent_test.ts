import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExecutionContext } from './context.ts'
import type { AgentTypesManager } from '../agent/types/manager.ts'
import type { Bus } from '../bus/bus.ts'
import type { ChannelManager } from '../channels/manager.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { SubagentTool } from './subagent.ts'
import type { InferenceSettings } from '../agent/llm-config.ts'
import { Tools } from './registry.ts'
import { SubOverrideStore } from '../agent/context/sub-override.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('sub task and call explicitly pin a same-Project draft; omission stays built-in', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shadow-sub-select-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SubOverrideStore(root)
  const revision = await store.save('Original behavior')
  const parent: SessionState = { sessionId: 'web:parent', segmentIndex: 0, projectId: 'p', agentType: 'sub' }
  const fields: Array<Parameters<SessionManager['buildSession']>[2]> = []
  const sessions = {
    getSessionState: () => parent, getAllowedSubagentModes: () => ['task', 'call'], assertCanCreateChild() {},
    executeOnce: (_key: string, run: () => Promise<string>) => run(),
    buildSession: async (_id: string, _parent: unknown, value: Parameters<SessionManager['buildSession']>[2]) => { fields.push(value) },
    configureTaskReview: async () => {}, startChild: async () => {}, startCall: async () => 'result',
  } as unknown as SessionManager
  const types = { resolve: (name: string) => ({ name, source: 'builtin' }) } as unknown as AgentTypesManager
  const tool = new SubagentTool({} as Bus, sessions, types, {} as ChannelManager, undefined, store, 'p')
  const ctx = { sessionId: parent.sessionId, projectId: 'p', physicalSessionId: 'physical', messageId: 'input' } as ExecutionContext
  const request = { agent_type: 'sub', description: 'Task', task: 'Work' }
  const receipt = JSON.parse(await tool.execute({ ...request, mode: 'task', sub_revision: revision }, ctx))
  assert.equal(receipt.subRevision, revision)
  await store.save('Replacement behavior')
  assert.match(await tool.execute({ ...request, mode: 'call' }, ctx), /invalid arguments.*agent_type/)
  assert.equal(fields.length, 1)
  assert.equal(await tool.execute({ description: request.description, task: request.task, mode: 'call', sub_revision: revision }, ctx), 'result')
  assert.deepEqual(fields.slice(0, 2).map(field => field?.subDraft), [0, 1].map(() => ({ revision, markdown: 'Original behavior' })))
  assert.equal(JSON.parse(await tool.execute(request, ctx)).subRevision, 'builtin')
  assert.equal(fields[2]?.subDraft, undefined)
  await assert.rejects(tool.execute({ ...request, sub_revision: 'f'.repeat(64) }, ctx), /not found/)
  await assert.rejects(tool.execute({ ...request, agent_type: 'verify', sub_revision: revision }, ctx), /built-in sub/)
  await assert.rejects(tool.execute({ ...request, sub_revision: revision }, { ...ctx, projectId: 'other' }), /same Project/)
  assert.equal(fields.length, 3)
  const verify = types.resolve('verify')!
  const generic = await store.forAgent(verify).save('Verify draft')
  const verifyRequest = { ...request, agent_type: 'verify', prompt_revision: generic }
  assert.equal(JSON.parse(await tool.execute(verifyRequest, ctx)).promptRevision, generic)
  assert.equal(fields[3]?.promptDraft?.markdown, 'Verify draft')
  await assert.rejects(tool.execute({ ...verifyRequest, agent_type: 'plan' }, ctx), /not found/)
  await assert.rejects(tool.execute({ ...verifyRequest, agent_type: 'a2a:outside' }, ctx), /does not support/)
  await assert.rejects(tool.execute({ ...verifyRequest, sub_revision: revision }, ctx), /not both/)
  assert.equal(fields.length, 4)
})

test('delegate defaults to temporary work, preserving explicit workdir and ignoring reusable role defaults', async () => {
  const workdir = { version: 2 as const, nodeId: 'node-a', workdirId: 'folder-a' }
  const parent: SessionState = {
    sessionId: 'discord:parent', segmentIndex: 3, mode: 'session',
    workspaceRoot: 'discord:root', workdir, folderId: 'folder-a',
  }
  let fields: Parameters<SessionManager['buildSession']>[2]
  let createdId = ''
  let starts = 0
  let calls = 0
  const sessions = {
    assertCanCreateChild: () => {},
    getAllowedSubagentModes: () => ['task', 'call'],
    getSessionState: () => parent,
    executeOnce: (_key: string, run: () => Promise<string>) => run(),
    buildSession: async (id: string, _parent: unknown, next: typeof fields) => { createdId = id; fields = next },
    configureTaskReview: async () => {},
    startChild: async () => { starts++ },
    startCall: async () => { calls++; return 'Call result' },
  } as unknown as SessionManager
  const types = {
    resolve: () => ({ name: 'general', defaultMode: 'session' }),
    allNames: () => ['general'],
  } as unknown as AgentTypesManager
  const channels = { createThread: () => { throw new Error('Temporary work must not create a thread') } } as unknown as ChannelManager
  const tool = new SubagentTool({} as Bus, sessions, types, channels)
  const context = {
    channel: 'discord', chatId: 'parent', senderId: 'user', messageId: 'input',
    sessionId: parent.sessionId, physicalSessionId: 'physical',
  } as ExecutionContext
  assert(!('mode' in tool.parameters.properties))
  assert.deepEqual(tool.parameters.required, ['task'])
  assert.match(await tool.execute({ mode: 'session', description: 'Legacy' }, context), /persistent:true/)
  assert.equal(createdId, '')
  assert.match(await tool.execute({ description: 'No task' }, context), /task is required/)
  const receipt = JSON.parse(await tool.execute({ description: 'Work', task: 'Do work' }, context))
  assert.equal(receipt.mode, 'task')
  assert.equal(receipt.taskId, createdId)
  assert.equal(receipt.executionId, createdId)
  assert.match(createdId, /^virtual:general-/)
  assert.equal(fields?.mode, 'task')
  assert.equal(fields?.name, 'Work')
  assert.equal(fields?.description, 'Work')
  await tool.execute({ mode: 'task', title: 'Parent title', description: 'Parent description', task: 'Do work' }, context)
  assert.equal(fields?.name, 'Parent title')
  assert.equal(fields?.description, 'Parent description')
  await tool.execute({ title: 'No discovery description', task: 'Worker instruction' }, context)
  assert.equal(fields?.name, 'No discovery description')
  assert.equal(fields?.description, undefined)
  assert.match(await tool.execute({ task: 'Missing title' }, context), /title is required/)
  await assert.rejects(tool.execute({ mode: 'task', title: ' ', description: 'Purpose', task: 'Work' }, context), /session name/)
  assert.match(await tool.execute({ mode: 'task', title: 'Title', description: 'x'.repeat(4001), task: 'Work' }, context), /4000/)
  assert.equal(fields?.workspaceRoot, 'discord:root')
  assert.equal(fields?.workdir, workdir)
  assert.equal(fields?.folderId, 'folder-a')
  assert.equal(fields?.parentSessionId, parent.sessionId)
  assert.equal(starts, 3)
  parent.agentType = 'general'
  assert.equal(await tool.execute({ mode: 'call', title: 'Ignored call title', description: 'Leaf', task: 'Inspect' }, context), 'Call result')
  assert.equal(calls, 1)
  assert.equal(fields?.name, undefined)
  assert.equal(fields?.description, 'Leaf')
  assert.equal(fields?.agentType, 'general')
  assert.equal(fields?.reportTo, undefined)
})

test('subagent permits task inference overrides but calls reject explicit fields and inherit caller settings', async () => {
  const parent: SessionState = { sessionId: 'web:parent', mode: 'session', segmentIndex: 0, config: { model: 'parent', reasoningEffort: 'high' } }
  const fields: Array<Parameters<SessionManager['buildSession']>[2]> = []
  const validated: InferenceSettings[] = []
  const sessions = {
    getSessionInferenceDefaults: () => ({ model: 'project', reasoningEffort: 'medium' }),
    getSessionState: (id: string) => id === parent.sessionId ? parent : {
      sessionId: id, config: { model: 'role', reasoningEffort: 'low', ...fields.at(-1)?.config },
    }, getAllowedSubagentModes: () => ['task', 'call'], assertCanCreateChild() {},
    executeOnce: (_key: string, run: () => Promise<string>) => run(),
    validateExecutionInference: async (settings: InferenceSettings) => {
      if (settings.model === 'unsupported') throw new Error('Model is not selectable')
      validated.push(settings)
    },
    buildSession: async (_id: string, _parent: unknown, value: Parameters<SessionManager['buildSession']>[2]) => { fields.push(value) },
    configureTaskReview: async () => {},
    startChild: async () => {}, startCall: async () => 'result',
  } as unknown as SessionManager
  const types = { resolve: () => ({ name: 'general', model: 'role', reasoningEffort: 'low' }), allNames: () => ['general'] } as unknown as AgentTypesManager
  const tool = new SubagentTool({} as Bus, sessions, types, {} as ChannelManager)
  const context = { sessionId: parent.sessionId, physicalSessionId: 'physical', messageId: 'input' } as ExecutionContext
  const chosen = JSON.parse(await tool.execute({ description: 'Task', task: 'Work', model: 'chosen', effort: 'medium' }, context))
  assert.deepEqual([chosen.model, chosen.effort], ['chosen', 'medium'])
  assert.deepEqual(fields[0]?.config, { model: 'chosen', reasoningEffort: 'medium' })
  for (const overrides of [
    { model: 'chosen' }, { model: 'parent' }, { effort: 'low' }, { effort: 'high' },
    { model: 'parent', effort: 'high' }, { model: null }, { effort: null },
    { model: undefined }, { effort: undefined },
  ]) {
    assert.match(await tool.execute({ mode: 'call', description: 'Call', task: 'Inspect', ...overrides }, context), /cannot specify model or effort/)
  }
  assert.equal(fields.length, 1)
  assert.equal(validated.length, 1)
  context.model = 'active-caller'
  context.reasoningEffort = 'medium'
  await tool.execute({ mode: 'call', description: 'Call', task: 'Inspect' }, context)
  assert.deepEqual(fields[1]?.config, { model: 'active-caller', reasoningEffort: 'medium' })
  await tool.execute({ mode: 'call', description: 'Call fallback', task: 'Inspect' }, { ...context, model: undefined, reasoningEffort: undefined })
  assert.deepEqual(fields[2]?.config, parent.config)
  assert.equal(validated[0]?.model, 'chosen')
  await assert.rejects(tool.execute({ description: 'Bad', task: 'Work', effort: 'invalid' }, context))
  await assert.rejects(tool.execute({ description: 'Bad', task: 'Work', model: 'unsupported' }, context), /not selectable/)
  assert.equal(fields.length, 3)
  const inherited = JSON.parse(await tool.execute({ description: 'Default', task: 'Work' }, context))
  assert.deepEqual([inherited.model, inherited.effort], ['role', 'low'])
})

// Exercise the public registry gate, not just SubagentTool.execute: this was
// where remote parents were rejected before orchestration could run on Main.
test('registry delegates remote tasks with opaque parent binding and rejects calls before creation', async () => {
  const workdir = { version: 2 as const, nodeId: 'child-node', workdirId: 'opaque-folder', displayPathSnapshot: 'Z:\\not-a-main-path' }
  const parent: SessionState = { sessionId: 'web:parent', segmentIndex: 2, mode: 'session', workdir, folderId: 'registered-folder', workspaceRoot: 'web:root' }
  const fields: Array<Parameters<SessionManager['buildSession']>[2]> = []
  let starts = 0
  let calls = 0
  const sessions = {
    getSessionState: () => parent, getAllowedSubagentModes: () => ['task', 'call'], assertCanCreateChild() {},
    executeOnce: (_key: string, run: () => Promise<string>) => run(),
    buildSession: async (_id: string, _parent: unknown, next: Parameters<SessionManager['buildSession']>[2]) => { fields.push(next) },
    configureTaskReview: async () => {},
    startChild: async () => { starts++ }, startCall: async () => { calls++; return 'unexpected' },
  } as unknown as SessionManager
  const types = { resolve: () => ({ name: 'general' }), allNames: () => ['general'] } as unknown as AgentTypesManager
  const tools = new Tools('.')
  tools.register(new SubagentTool({} as Bus, sessions, types, {} as ChannelManager))
  const context = {
    sessionId: parent.sessionId, physicalSessionId: 'parent-2', messageId: 'input',
    tools, signal: new AbortController().signal,
    remoteWorkdir: { nodeId: workdir.nodeId, workdirId: workdir.workdirId, executor: {} },
  } as unknown as ExecutionContext
  for (const mode of [undefined, 'task']) {
    const result = await tools.execute('delegate', { ...(mode ? { mode } : {}), task: 'Inspect the child folder', description: 'Remote task' }, context)
    assert.equal(typeof result, 'string')
    assert.equal(JSON.parse(result as string).mode, 'task')
    const child = fields.at(-1)!
    assert.deepEqual(child?.workdir, workdir)
    assert.equal(child?.folderId, parent.folderId)
    assert.equal(child?.workspaceRoot, parent.workspaceRoot)
  }
  assert.equal(starts, 2)
  const result = await tools.execute('delegate', { mode: 'call', task: 'Inspect', description: 'Remote call' }, context)
  assert.match(String(result), /call mode is not supported on remote workdirs/)
  assert.match(String(result), /Use task mode.*no subagent was started/)
  assert.equal(fields.length, 2)
  assert.equal(calls, 0)
  for (const binding of [undefined, { ...workdir, workdirId: 'stale' }]) {
    parent.workdir = binding
    const denied = await tools.execute('delegate', { mode: 'task', task: 'Inspect', description: 'Stale context' }, context)
    assert.match(String(denied), /remote parent workdir binding is missing or changed/)
    assert.equal(fields.length, 2, 'Never fall back to Main when the parent binding is stale')
  }
})


test('unknown-role errors do not advertise internal dispatcher roles', async () => {
  const sessions = {
    getSessionState: () => ({ sessionId: 'web:parent', mode: 'session' }),
    getAllowedSubagentModes: () => ['task'], assertCanCreateChild() {},
  } as unknown as SessionManager
  const types = {
    resolve: () => undefined,
    all: () => [
      { name: 'general', root: true }, { name: 'sub' }, { name: 'dispatcher', root: true },
    ],
  } as unknown as AgentTypesManager
  const tool = new SubagentTool({} as Bus, sessions, types, {} as ChannelManager)
  const result = await tool.execute({ agent_type: 'missing', description: 'Unknown', task: 'Inspect' },
    { sessionId: 'web:parent' } as ExecutionContext)
  assert.match(result, /Available: general, sub/)
  assert.doesNotMatch(result, /dispatcher/)
})


test('delegate creates and reuses persistent members without forwarding creation settings on reuse', async () => {
  const parent = { sessionId: 'web:parent', agentType: 'general', folderId: 'original' }
  const requests: Record<string, unknown>[] = []
  const sessions = {
    getSessionState: () => parent, getAllowedSubagentModes: () => ['task'],
    assertCanCreateChild(id: string, mode: string) { assert.equal(id, parent.sessionId); assert.equal(mode, 'task') },
    executeOnce: (_key: string, run: () => Promise<string>) => run(),
    delegateTeam: async (_ctx: ExecutionContext, request: Record<string, unknown>) => {
      requests.push(request)
      return { sessionId: 'web:member', taskId: `task-${requests.length}` }
    },
    async recordTouchedFolder(_id: string, folder: string) { assert.equal(folder, 'selected') },
  } as unknown as SessionManager
  const types = { resolve: (name: string) => ({ name, blockedTools: name === 'restricted' ? ['session_create'] : [] }) } as unknown as AgentTypesManager
  const tool = new SubagentTool({} as Bus, sessions, types, {} as ChannelManager)
  const ctx = { sessionId: parent.sessionId, physicalSessionId: 'segment', messageId: 'input', toolCallName: 'delegate', toolCallId: 'admit',
    tools: { executionTargetFolder: async () => ({ id: 'selected', kind: 'local' }) } } as unknown as ExecutionContext
  const create = { persistent: true, task: 'First', title: 'Member', agent_type: 'sub', workspace: 'selected' }
  const reuse = { sessionId: 'web:member', task: 'Second' }
  assert.equal(tool.name, 'delegate')
  assert.equal(JSON.parse(await tool.execute(create, ctx)).taskId, 'task-1')
  assert.equal(requests[0].agentType, 'sub')
  assert.equal(requests[0].folderId, 'selected')
  assert.equal(requests[0].executionKey, 'segment:input:admit')
  assert.equal(JSON.parse(await tool.execute(reuse, { ...ctx, toolCallId: 'again' })).taskId, 'task-2')
  assert.deepEqual(requests[1], { ...reuse, executionKey: 'segment:input:again', parentToolCallId: 'again', review: { mode: 'parent', max_rounds: 3, criteria: '' } })
  for (const extra of [{ mode: 'call' }, { agent_type: 'a2a:remote' }, { work: { key: 'x' } }, { report_to: 'web:other' },
    { preload_tools: {} }, { prompt_revision: 'x' }, { sub_revision: 'x' }, { review: { mode: 'agent' } }]) {
    for (const args of [create, reuse]) assert.match(await tool.execute({ ...args, ...extra }, ctx), /^Error:/)
  }
  for (const key of ['title', 'description', 'workspace', 'model', 'effort', 'workRoot', 'agent_type', 'persistent']) {
    assert.match(await tool.execute({ ...reuse, [key]: key === 'persistent' ? true : 'x' }, ctx), /does not accept/)
  }
  assert.match(await tool.execute({ persistent: true, description: 'not a title', task: 'Work' }, ctx), /title is required/)
  parent.agentType = 'restricted'
  assert.match(await tool.execute(create, ctx), /cannot create persistent/)
  assert.equal(requests.length, 2)
})
