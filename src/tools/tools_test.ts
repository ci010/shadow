import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowedSubagentModes, type ExecutionMode } from '../sessions/execution-mode.ts'
import '../testing/snapshot.ts'
import { Bus } from '../bus/bus.ts'
import { SessionTools, Tools } from './registry.ts'
import { ReadTool } from './read.ts'
import { WriteTool } from './filesystem.ts'
import { PlanWriteTool } from './plan-write.ts'
import { ExecTool } from './shell.ts'
import { SearchTool } from './search.ts'
import { ImportTool, type LoadableEntry } from './load-tool.ts'
import { InvokeTool } from './invoke-tool.ts'
import { SkillsManager } from '../skills/loader.ts'
import { ContinuationTool } from './background.ts'
import { LogTool } from './log.ts'
import { MessageTool } from './message.ts'
import { SessionTool } from './session.ts'
import { createWorkTools } from './work-operations.ts'
import { WORK_TOOL_NAMES } from './work-names.ts'
import type { ExecutionContext } from './context.ts'
import { requireToolText } from './tool.ts'
import type { WorkAlignment } from '../sessions/work-alignment.ts'
import type { TopicService } from '../sessions/topics.ts'
import { CallTool } from './call.ts'
import { DeferredCalls } from '../sessions/deferred-calls.ts'
import { SubagentTool } from './subagent.ts'
import { AskTool } from './ask.ts'
import { ReplyTool } from './reply.ts'
import type { InputRequests } from '../sessions/input-requests.ts'
import { CancelTool } from './cancel.ts'
import { SqlTool } from './sql.ts'
import type { ProjectConventions } from '../projects/conventions.ts'
import { BackgroundTaskManager } from '../agent/background-task.ts'
import { EventService } from '../events/service.ts'
import { getBuiltinAgentTypes } from '../agent/types/builtins.ts'
import { CommandHandlerManager } from './shell-commands/command-handler.ts'
import { ProcessManager } from '../execution/processes/manager.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { AgentTypesManager } from '../agent/types/manager.ts'
import type { ChannelManager } from '../channels/manager.ts'

/**
 * Pins the tool surface exposed to the LLM.
 *
 * Two layers are snapshotted:
 *  1. The base registry — every always-on tool's exact name, description, and
 *     JSON-schema parameters as sent on the wire. Tool definitions are static
 *     class fields, so this is deterministic.
 *  2. The filtered surface each built-in agent type receives once its
 *     `allowedTools` / `blockedTools` policy (and opt-in hiding) is applied.
 *     This makes it obvious, per agent, which tools are reachable.
 *
 * Heavy collaborators (SessionManager, ChannelManager) are stubbed because only
 * construction — not execution — is exercised here.
 *
 * Lazy tools (MCP servers and chrome-devtools)
 * are loaded on demand. Opt-in tools registered in the base
 * (plan_write, log, initiative) stay hidden unless an agent type
 * whitelists them.
 *
 * Regenerate snapshots after an intentional change with:
 *   pnpm test:update
 */

const WORKSPACE = '/workspace'
const stub = <T>(): T => ({} as unknown as T)

/**
 * Build a base tool registry mirroring the always-on tools registered in
 * `src/runtime/main/project-runtime.ts`, in the same registration order.
 */
function buildBaseTools(loadable = new Map<string, LoadableEntry>()): Tools {
  const bus = new Bus()
  const deliver = async (sessionId: string, input: { id: string }) => ({
    status: 'accepted' as const, sessionId, inputId: input.id,
  })
  const events = new EventService(WORKSPACE, bus, deliver)
  const backgroundTasks = new BackgroundTaskManager(bus, events)
  const commandHandler = new CommandHandlerManager()
  const processManager = new ProcessManager()

  const tools = new Tools(WORKSPACE)
  tools.register(new ReadTool(WORKSPACE))
  tools.register(new WriteTool(WORKSPACE))
  tools.register(new PlanWriteTool(WORKSPACE))
  tools.register(
    new ExecTool(
      WORKSPACE,
      120_000,
      commandHandler,
      processManager,
      undefined,
      backgroundTasks,
    ),
  )
  const importer = new ImportTool(loadable, WORKSPACE)
  for (const tool of createWorkTools(stub<WorkAlignment>())) importer.registerBuiltin(tool.name, tool)
  tools.register(new SearchTool(WORKSPACE))
  tools.register(new InvokeTool(importer))
  tools.register(new ContinuationTool(backgroundTasks, stub<SessionManager>()))
  tools.register(new LogTool(WORKSPACE))
  tools.register(new SessionTool(stub<TopicService>()))
  tools.register(
    new MessageTool(bus, () => true, () => undefined, () => undefined, deliver),
  )
  tools.register(new AskTool(stub<InputRequests>()))
  tools.register(new ReplyTool(stub<InputRequests>()))
  tools.register(new CancelTool(stub<SessionManager>()))
  const subagent = new SubagentTool(bus, stub<SessionManager>(), stub<AgentTypesManager>(), stub<ChannelManager>())
  tools.register(subagent)
  tools.register(new CallTool(subagent))
  tools.register(new SqlTool(stub<ProjectConventions>(), 'test', async () => { throw new Error('Not invoked in tool snapshots') }))
  return tools
}

test('tools — base tool definitions as sent to the LLM API are pinned', (t) => {
  // Exactly the JSON payload placed in the request body's `tools` field for
  // OpenAI-compatible providers (`body.tools = getDefinitions()`). undefined
  // `optIn` is dropped by JSON.stringify, matching the on-the-wire format.
  const payload = JSON.stringify(buildBaseTools().getDefinitions(), null, 2)
  t.assert.snapshot(payload)
})

test('deferred leaves expose and execute only read-only research, without widening role grants', () => {
  const base = buildBaseTools()
  const tools = new SessionTools(base, WORKSPACE)
  tools.setExecutionScope('call', [], undefined, true)
  assert.deepEqual(tools.getDefinitions().map(d => d.function.name).sort(), ['read', 'search'])
  assert.equal(tools.canUseDynamic('arbitrary_tool'), false)
  assert.equal(tools.executionDenial('read', { path: 'README.md' }), undefined)
  assert.equal(tools.executionDenial('search', { query: 'example' }), undefined)
  for (const name of ['exec', 'write', 'invoke_tool', 'read']) {
    assert.match(tools.executionDenial(name, { path: 'v:skills/git-github' })!, /Blocked: Deferred/)
  }
  const restricted = new SessionTools(base, WORKSPACE, ['search'])
  restricted.setExecutionScope('call', [], undefined, true)
  assert.deepEqual(restricted.names(), ['search'])
})

test('call rejects mixed operations and script waits; admission failures do not consume pending slots', async () => {
  await using deferredCalls = new DeferredCalls(new AbortController().signal)
  const call = new CallTool(stub<SubagentTool>())
  const ctx = { deferredCalls, toolCallName: 'call' } as ExecutionContext
  for (const args of [{}, { wait: false }, { wait: true, task: 'no' }, { wait: true, defer: true }, { task: 'x', defer: 1 }]) {
    assert.match(await call.execute(args, ctx), /^Error:/)
  }
  assert.match(await call.execute({ wait: true }, { ...ctx, scriptInvocation: true }), /native call/)
  assert.equal(await deferredCalls.start(async () => 'Error: denied'), 'Error: denied')
  for (let i = 0; i < 4; i++) {
    await deferredCalls.start(async (_, admit) => {
      admit(String(i))
      if (!i) throw new Error('leaf failure')
      return JSON.stringify({ result: i })
    })
  }
  assert.match(await deferredCalls.start(async () => assert.fail('unexpected admission')), /limit 4/)
  const { results } = JSON.parse(await call.execute({ wait: true }, ctx))
  assert.equal(results[0].status, 'failed')
  assert.equal(results[3].result, 3)
  assert.equal(deferredCalls.size, 0)
})

test('an explicit empty tool allowlist denies base and dynamically imported tools', () => {
  const base = buildBaseTools()
  const tools = new SessionTools(base, WORKSPACE, [])
  assert.deepEqual(tools.getDefinitions(), [])
  assert.equal(tools.has('read'), false)
  assert.equal(tools.has('exec'), false)
  assert.equal(tools.canUseDynamic('arbitrary_tool'), false)
  assert.deepEqual(tools.snapshot().getDefinitions(), [])
})

test('Work-enabled restrictive roles use the actual lazy catalog without the legacy base tool', async () => {
  const catalog = new Map<string, LoadableEntry>()
  const base = buildBaseTools(catalog)
  assert.deepEqual([...catalog.keys()], [...WORK_TOOL_NAMES])
  assert.equal(catalog.has('work'), false)
  assert.equal(base.get('work'), undefined)
  assert(!base.getDefinitions().some(def => def.function.name === 'work'))
  const roles = (await getBuiltinAgentTypes()).filter(role => role.allowedTools?.includes('work'))
  assert.deepEqual(roles.map(role => role.name).sort(), ['explore', 'plan', 'verify'])
  for (const role of roles) {
    const tools = new SessionTools(base, WORKSPACE, role.allowedTools, role.blockedTools)
    try {
      assert(tools.has('invoke_tool'), `${role.name} needs the Work gateway`)
      assert.equal(tools.has('work'), false)
      assert(!tools.getDefinitions().some(def => def.function.name === 'work'))
      assert.equal(tools.canUseDynamic('unrelated_dynamic'), false)
      assert.match(requireToolText(await tools.execute('work', {}, { tools } as ExecutionContext)), /unknown tool/)
      for (const name of WORK_TOOL_NAMES) {
        assert(tools.canUseDynamic(name), `${role.name} must retain ${name}`)
        // Invalid legacy arguments reach live schema validation, never the stubbed
        // WorkAlignment. This exercises the real fixture importer and gateway.
        const result = await tools.execute('invoke_tool', { name, args: { action: 'retired' } }, {
          tools, sessionId: 'fixture', signal: new AbortController().signal,
        } as ExecutionContext)
        assert.match(requireToolText(result), /invalid arguments/)
        assert(tools.hasDynamic(name))
        assert(!tools.getDefinitions().some(def => def.function.name === name), 'Lazy writes must not enter the base surface')
      }
      for (const mode of ['task', 'call'] as const) {
        tools.setExecutionScope(mode, [])
        for (const name of WORK_TOOL_NAMES) assert.equal(tools.canUseDynamic(name), false)
      }
    } finally { await tools.resetDynamicAndWait() }
  }
})

test('tools — tool surface per agent type', async (t) => {
  // For each built-in agent type, apply its allow/block policy (plus opt-in
  // hiding) and pin the resulting reachable tool names. Sorted by name so the
  // snapshot order is stable regardless of directory read order.
  const base = buildBaseTools()
  const types = (await getBuiltinAgentTypes())
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const type of types) {
    await t.test(type.name, (st) => {
      const session = new SessionTools(
        base,
        WORKSPACE,
        type.allowedTools,
        type.blockedTools,
      )
      st.assert.snapshot(session.names().join('\n'))
    })
  }
})

test('scoped tool descriptions match the modes advertised to the model', () => {
  const base = buildBaseTools()
  const cases: Array<[ExecutionMode, boolean]> = [
    ['session', false], ['session', true], ['task', true], ['call', true],
  ]
  for (const [mode, parent] of cases) {
    const tools = new SessionTools(base, WORKSPACE)
    const modes = allowedSubagentModes(mode, parent)
    tools.setExecutionScope(mode, modes)
    const definitions = tools.getDefinitions()
    assert.equal(definitions.some(def => def.function.name === 'session_create'), mode === 'session')
    const subagent = definitions.find(def => def.function.name === 'subagent')?.function
    const call = definitions.find(def => def.function.name === 'call')?.function
    assert.equal(!!subagent, modes.includes('task'))
    assert.equal(!!call, modes.includes('call'))
    if (subagent) {
      assert.deepEqual(subagent.parameters.required, ['title', 'task'])
      assert(!('mode' in subagent.parameters.properties))
    }
    if (call) {
      assert.equal(call.parameters.required, undefined)
      assert.deepEqual(Object.keys(call.parameters.properties), ['task', 'description', 'defer', 'wait'])
    }
    if (mode === 'call') {
      for (const name of ['ask', 'reply', 'message']) assert(!definitions.some(def => def.function.name === name))
      const exec = definitions.find(def => def.function.name === 'exec')!
      assert.doesNotMatch(JSON.stringify(exec), /fire-and-forget|NOT killed|0 = run in background/)
    }
  }
  const listed = (allow?: string[], block?: string[]) => new SessionTools(base, WORKSPACE, allow, block).names()
  assert(listed(['subagent']).includes('call'), 'preserve legacy grants')
  assert(listed(['call']).includes('call'))
  assert(!listed(['call']).includes('subagent'))
  assert(!listed(undefined, ['subagent']).includes('call'), 'preserve legacy blocks')
  assert(!listed(undefined, ['call']).includes('call'))
})


for (const phase of ['bootstrap', 'implementation'] as const) {
  test(`automatic Work ${phase}: ask is hidden and denied through all gateways; lazy comments remain callable`, async () => {
    const base = new Tools(WORKSPACE)
    let questions = 0, comments = 0
    const ask = { name: 'ask', description: 'fixture question', parameters: { type: 'object' as const, properties: {} },
      async execute() { questions++; return 'unexpected question delivery' } }
    base.register(ask)
    const importer = new ImportTool(new Map<string, LoadableEntry>(), WORKSPACE)
    const alignment = { async createWorkNote(author: string, input: unknown) {
      comments++; assert.equal(author, 'work-executor:fixture')
      assert.deepEqual(input, { workKey: 'work:d4557ed7-e276-52d1-8beb-59d95f7d7e39', body: 'Need coordinator input', notifyManager: true })
      return { notification: 'queued' }
    } } as unknown as WorkAlignment
    for (const tool of createWorkTools(alignment)) importer.registerBuiltin(tool.name, tool)
    base.register(new InvokeTool(importer))
    const tools = new SessionTools(base, WORKSPACE)
    tools.setExecutionScope('session', ['call'])
    // SessionManager applies this host restriction for both automatic phases,
    // independent of the incoming event's channel label (even a misleading web label).
    tools.restrictChannelTools('web', 'work-executor:fixture')
    tools.restrictAutomaticWorkTools()
    tools.registerDynamic(ask) // importing a same-named tool cannot lift the ceiling
    const context = { tools, sessionId: 'work-executor:fixture', signal: new AbortController().signal } as ExecutionContext
    try {
      for (const scoped of [tools, tools.snapshot()]) {
        const ctx = { ...context, tools: scoped }
        assert(!scoped.getDefinitions().some(def => def.function.name === 'ask'))
        assert(!scoped.activeDynamicTools().some(tool => tool.name === 'ask'))
        assert.equal(scoped.canUseDynamic('ask'), false)
        for (const result of [
          await scoped.execute('ask', {}, ctx),
          await scoped.executeDynamic('ask', {}, ctx),
          await scoped.execute('invoke_tool', { name: 'ask', args: {} }, ctx),
        ]) assert.match(requireToolText(result), /work_note_create.*notifyManager/)
        assert.match(scoped.executionDenial('invoke_tool', { name: 'ask', args: {} })!, /no ask delivery channel/)
      }
      assert.equal(questions, 0)
      const result = await tools.execute('invoke_tool', { name: 'work_note_create', args: {
        workKey: 'work:d4557ed7-e276-52d1-8beb-59d95f7d7e39', body: 'Need coordinator input', notifyManager: true,
      } }, context)
      assert.deepEqual(JSON.parse(requireToolText(result)), { notification: 'queued' })
      assert.equal(comments, 1)
      assert(tools.hasDynamic('work_note_create'), 'actual catalog importer activated the comment tool')
      const ordinary = new SessionTools(base, WORKSPACE)
      ordinary.restrictChannelTools('web', 'web:ordinary')
      assert(ordinary.getDefinitions().some(def => def.function.name === 'ask'))
      assert.equal(ordinary.executionDenial('ask', {}), undefined, 'legitimate channel ask remains available')
    } finally { await tools.resetDynamicAndWait() }
  })
}
