import { scheduleAuthoring } from '../workflows/schedule-authoring.ts'
import { WorkflowTool } from '../workflows/management.ts'
import { userScheduleHandler } from './user-execution.ts'
import { canManageSchedule } from './schedule-owner.ts'
import { WorkflowRuntime } from '../workflows/runtime.ts'
import { projectStoragePath } from '../utils/data-paths.ts'
import { requireToolText } from '../tools/tool.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { CronAddTool, CronListTool, registerCronTools } from '../tools/cron.ts'
import { ImportTool } from '../tools/load-tool.ts'
import { InvokeTool } from '../tools/invoke-tool.ts'
import { SearchTool } from '../tools/search.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { LearningService } from '../agent/learning/service.ts'
import { createProjectScope } from '../projects/scope.ts'
import { createLearnCommand } from '../slash-commands/handlers/learn.ts'
import { LearningRunError, LearningRuntime } from '../agent/learning/pipelines.ts'
import { LearningTools } from '../agent/learning/tools.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { ChatMessage, LLMProvider, LLMResponse } from '../providers/provider.ts'
import { SessionManager, type SessionManagerDeps } from '../sessions/session-manager.ts'
import type { SessionState, SessionStore } from '../sessions/session-store.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { sessionsApiPlugin } from '../sessions/routes.ts'
import type { SessionMessageInput } from '../sessions/input.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { TestCronService as CronService } from './testing.ts'
import { cronContextMode, parseStoredCronJobs } from './service.ts'
import { CronDispatcher } from './dispatch.ts'
import { watchAutomationSessions } from './notifications.ts'
import { registerAutomationRoutes } from './routes.ts'
import { AutomationProfileService } from './profile.ts'
import { LEARNING_AUTOMATIONS, resolveAutomationSession } from './contracts.ts'

test('stored attention requires a fresh user job and a valid policy', () => {
  const job = { id: 'daily', createdAt: new Date().toISOString(), session: 'fresh', task: 'Check CI', schedule: '0 9 * * *',
    originSessionId: 'web:owner', attention: { mode: 'auto', criteria: 'Release blocked' } }
  const parse = (patch: object) => parseStoredCronJobs({ version: 1, ownershipVersion: 2, jobs: [{ ...job, ...patch }] }).jobs[0]
  assert.deepEqual(parse({}).attention, job.attention)
  for (const mode of ['always', 'on-failure', 'never', 'auto']) assert.deepEqual(parse({ attention: { mode } }).attention, { mode })
  assert.equal(parse({ attention: undefined }).attention, undefined)
  for (const patch of [
    { session: 'existing', target: { sessionId: 'web:owner' } }, { source: 'learning' }, { originSessionId: undefined },
    { id: 'system:organizer' }, { id: 'default:cleanup' }, { executionLimits: { allowedTools: [], inferenceRequests: 1, toolCalls: 1, argumentBytes: 100 } },
    { attention: null }, { attention: { mode: 'on-change' } }, { attention: { mode: 'always', criteria: 'x' } },
    { attention: { mode: 'auto', criteria: '  ' } }, { attention: { mode: 'auto', criteria: 'x'.repeat(2001) } },
  ]) assert.throws(() => parse(patch), /Invalid/)
})

const input = (content: string): SessionMessageInput => ({
  kind: 'message', id: crypto.randomUUID(), timestamp: new Date().toISOString(), content, policy: 'queue',
  source: { kind: 'event', eventId: crypto.randomUUID(), type: 'cron-tick', source: 'cron' },
})
const wait = () => new Promise<void>(resolve => setImmediate(resolve))
async function until(check: () => boolean) {
  const deadline = Date.now() + 5000
  while (!check()) { assert(Date.now() < deadline, 'fixture timed out'); await wait() }
}
function fixture(workspace: string, store: SessionStore, settings: {
  remoteOnline?: boolean; learningReceipt?: boolean; failedLearningWrite?: boolean; providerError?: string
} = {}) {
  const bus = new Bus()
  const tools = new Tools(workspace)
  const requests: Array<{ sessionId: string; messages: ChatMessage[]; signal: AbortSignal; model: string; effort?: string }> = []
  const provider: LLMProvider = {
    name: 'fixture', listModels: () => ['fixture', 'scheduled-model'],
    listModelInfos: async () => [{ id: 'fixture' }, { id: 'scheduled-model', reasoningEfforts: ['high'] }],
    async chat(messages, _tools, options) {
      const request = { sessionId: JSON.parse(String(messages[0].content).split('\n')[0]).sessionId, messages: structuredClone(messages), signal: options!.signal!, model: options!.model, effort: options!.reasoningEffort }
      requests.push(request)
      if (settings.providerError) throw new Error(settings.providerError)
      if (settings.failedLearningWrite && request.sessionId.startsWith('cron:') && !messages.some(m => m.role === 'tool' && m.name === 'write')) {
        return { content: '', toolCalls: [{ id: 'failed-write', name: 'write',
          arguments: { path: 'v:memory/topics/fixture.md', content: 'not persisted' } }] }
      }
      if (settings.learningReceipt && request.sessionId.startsWith('cron:') && !messages.some(m => m.role === 'tool' && m.name === 'learning_result')) {
        return { content: '', toolCalls: [{ id: 'receipt', name: 'learning_result',
          arguments: { status: 'no_change', summary: 'Reviewed the fixture activity; no reusable signal.' } }] }
      }
      if (JSON.stringify(messages.at(-1)?.content).includes('hold')) {
        return await new Promise<LLMResponse>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
          if (request.signal.aborted) reject(request.signal.reason)
        })
      }
      return { content: `response-${requests.length}`, toolCalls: [] }
    },
  }
  const manager = new SessionManager({
    workspace, store, bus, provider, tools, backgroundTasks: { listTasks: () => [], detachSessionOutput: () => {} },
    projectId: 'org-a', ownsFolder: (id: string) => id === 'folder-a',
    ownsWorkdir: (ref: { workdirId: string }) => ref.workdirId !== 'foreign',
    workdirLookup: () => ({ node: settings.remoteOnline === false ? 'offline' : 'online', workdir: { online: true } }),
    remoteExecutor: { execute: () => { throw new Error('Unexpected remote tool execution') } },
    agentTypes: { resolve: (name: string) => ['general', 'reader', 'reflector', 'encapsulator', 'soul-reflector'].includes(name)
      ? { name, description: '', prompt: '', source: 'builtin', defaultMode: 'session',
        ...(settings.learningReceipt && name !== 'general' ? { allowedTools: ['learning_result', ...(settings.failedLearningWrite ? ['write'] : [])] } : {}),
        ...(name === 'reader' ? { allowedTools: ['read'] } : {}) } : undefined },
    handoffManager: { shouldHandoff: () => false, getContextPolicy: () => undefined },
    context: { buildSystemPromptDetails: async (ctx: unknown) => ({ systemPrompt: JSON.stringify(ctx), sections: [] }) },
    getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
  } as unknown as SessionManagerDeps)
  const events: string[] = []
  const invalidations: Array<string | undefined> = []
  const dispatcher = new CronDispatcher(manager, async (job, sessionId, signal) => {
    signal.throwIfAborted()
    events.push(sessionId)
    await manager.deliver(sessionId, input(job.task ?? 'tick'))
  }, id => invalidations.push(id))
  const cron = new CronService(workspace, 'UTC', undefined, 'org-a')
  cron.setHandler(userScheduleHandler(manager, dispatcher))
  cron.setOnChanged(() => invalidations.push(undefined))
  const app = new Hono()
  registerAutomationRoutes(app, cron, manager, 'org-a')
  sessionsApiPlugin(manager)(app)
  return { manager, cron, dispatcher, app, requests, events, invalidations, bus, tools }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: existing self/peer and fresh ticks preserve context and persist immutable run metadata`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const workflows = f.cron.workflow
      try {
        await f.manager.start()
        await f.cron.start()
        const workdir = { version: 2 as const, nodeId: 'remote-a', workdirId: 'folder-a', displayPathSnapshot: 'Z:\\not-on-main' }
        await f.manager.buildSession('web:origin', undefined, { folderId: 'folder-a', initiativeId: 'work:d4557ed7-e276-52d1-8beb-59d95f7d7e39', workdir })
        await f.manager.deliver('web:origin', input('PARENT TRANSCRIPT SENTINEL'))
        await until(() => f.manager.getSessionState('web:origin')?.executionStatus === 'completed')
        await f.manager.buildSession('web:peer', undefined, { agentType: 'reader' })
        const tool = new CronAddTool(f.cron, f.manager, name => name === 'general')
        const ctx = { sessionId: 'web:origin', signal: new AbortController().signal } as ExecutionContext
        for (const options of [{}, { session: 'existing', targetSessionId: 'web:peer' }, { session: 'fresh' }]) {
          assert.match(await tool.save({
            schedule: 'every 1h', task: `task-${options.session ?? 'existing'}`, name: 'Useful name', ...options,
          }, ctx), /Created job/)
        }
        const jobs = f.cron.listJobs()
        assert.deepEqual(jobs.map(cronContextMode), ['existing', 'existing', 'fresh'])
        assert(jobs.every(job => job.originSessionId === 'web:origin'))
        assert(jobs.every(job => !Object.hasOwn(job, 'isolated')))
        const listing = await new CronListTool(f.cron).execute({}, ctx)
        assert.match(listing, /Cron: web:origin \(existing\)/)
        assert.match(listing, /Cron: web:peer \(existing\)/)
        assert.match(listing, /Automation: new session per run \(fresh\)/)
        for (let run = 0; run < 2; run++) {
          for (const job of jobs) {
            await f.cron.runNow(job.id)
            if (job.session !== 'fresh') {
              const target = job.target!.sessionId
              await until(() => f.manager.getSessionState(target)?.executionStatus === 'completed')
            }
          }
        }
        assert.deepEqual(f.events, ['web:origin', 'web:peer', 'web:origin', 'web:peer'])
        assert.equal(workflows.inspect().runs.length, 6)
        assert.equal(workflows.inspect().runs.filter(r => r.output?.execution === 'delivered').length, 4)
        assert.equal(workflows.inspect().runs.filter(r => r.output?.execution === 'completed').length, 2)
        assert(workflows.inspect().runs.every(run => run.status === 'completed' && run.output?.sessionId))
        assert(workflows.inspect().runs.every(run => !run.id.startsWith('cron:')), 'Workflow run IDs are not model session IDs')
        const fresh = (await f.manager.listHistoryStates()).filter(s => s.automation)
        assert.equal(fresh.length, 2)
        assert.equal(f.manager.listSessions().filter(row => row.automation).length, 0)
        assert.equal(f.manager.getSessionState(fresh[0].sessionId), null)
        await assert.rejects(f.manager.deliver(fresh[0].sessionId, input('Must not revive')), /Archived execution|not.*[Pp]roject|closed/)
        assert.equal((await store.listAllStates())[fresh[0].sessionId], undefined)
        assert.notEqual(fresh[0].automation!.runId, fresh[1].automation!.runId)
        for (const state of fresh) {
          assert.equal(state.sessionId, `cron:${state.automation!.runId}`)
          assert.equal(state.projectId, 'org-a')
          assert.equal(state.mode, 'task')
          assert.equal(state.executionStatus, 'completed')
          assert.equal(state.parent, undefined)
          assert.equal(state.parentSessionId, null)
          assert.equal(state.workspaceRoot, 'web:origin')
          assert.equal(state.folderId, 'folder-a')
          assert.deepEqual(state.workdir, workdir)
          assert.equal(state.automation!.config!.task, 'task-fresh')
          const request = f.requests.find(r => r.sessionId === state.sessionId)!
          assert.equal(JSON.stringify(request.messages).includes('PARENT TRANSCRIPT SENTINEL'), false)
          assert.deepEqual(JSON.parse(String(request.messages[0].content).split('\n')[0]).workdir, workdir)
          assert.deepEqual((await store.readArchivedState!(state.sessionId))!.automation, state.automation)
        }
        const peerRequests = f.requests.filter(r => r.sessionId === 'web:peer')
        assert(peerRequests[1].messages.some(m => m.role === 'assistant'))
        assert.equal(JSON.stringify(peerRequests).includes('PARENT TRANSCRIPT SENTINEL'), false)
        const peerPrompt = JSON.parse(String(peerRequests[0].messages[0].content).split('\n')[0])
        assert.equal(peerPrompt.agent.name, 'reader')
        assert.deepEqual(peerPrompt.agent.allowedTools, ['read'])
        assert.equal(peerPrompt.workdir, undefined)
        assert.equal(f.manager.getSessionState('web:peer')!.automation, undefined)
        jobs[2].task = 'Mutated client copy'
        assert.equal(f.cron.listJobs()[2].task, 'task-fresh')
        const graph = await (await f.app.request('/api/sessions/graph')).json()
        assert.equal(graph.sessions.filter((s: SessionState) => s.automation).length, 2)
        assert.equal(f.invalidations.length >= 5, true)
        await f.cron.stop()
        await f.manager.stop()
        await f.manager.start()
        await f.cron.start()
        assert.deepEqual((await f.manager.readSessionState(fresh[0].sessionId))!.automation, fresh[0].automation)
        assert.equal(f.cron.listJobs()[1].target!.sessionId, 'web:peer')
        assert.equal(f.cron.listJobs()[2].session, 'fresh')
        await f.cron.runNow(jobs[1].id)
        await until(() => f.manager.getSessionState('web:peer')?.executionStatus === 'completed')
        assert.equal(f.requests.filter(r => r.sessionId === 'web:peer').length, 3)
      } finally { await workflows.stop(); await f.cron.stop(); await f.manager.stop(); store.close?.() }
    })
  })

  test(Store.name + ': owner preview, trial, notification, cross-session controls and deletion-safe fresh execution', async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const { manager, cron, requests } = fixture(workspace, store)
      const ctx = { sessionId: 'web:source', channel: 'web', admin: true, projectId: 'org-a', inputSource: 'user', signal: new AbortController().signal,
        resolveToolTarget: async () => ({ remoteWorkdir: { nodeId: 'child', workdirId: 'folder-a' }, fileChangeTarget: { nodeId: 'child', workdirId: 'folder-a', folderId: 'folder-a' } }) } as unknown as ExecutionContext
      const peer = { ...ctx, sessionId: 'web:peer' }
      const tool = new WorkflowTool(cron.workflow, {
        source: { name: 'unused', description: '', parameters: { type: 'object', properties: {} }, execute: async () => '' },
        schedule: scheduleAuthoring(cron.workflow, cron, manager, name => name === 'general'),
        canManageSchedule: (id, context) => canManageSchedule(manager, context, cron.listJobs().find(job => job.id === id)),
      })
      const invoke = async (action: string, input: Record<string, unknown>, context = ctx) => JSON.parse(await tool.execute({ action, input }, context))
      try {
        await manager.start(); await cron.start()
        await manager.buildSession(ctx.sessionId); await manager.buildSession(peer.sessionId)
        const due = new Date(Date.now() + 3_600_000).toISOString()
        const attention = { mode: 'auto', criteria: 'Release blocked' }
        const config = { task: 'Summarize', attention, schedule: 'at ' + due, session: 'fresh', workspace: 'Windows',
          maxInferenceRequests: 2, maxToolCalls: 3, timeoutMs: 30000, notification: { mode: 'always', sessionId: peer.sessionId } }
        const preview = await invoke('schedule-preview', config)
        assert.equal(preview.saved, false); assert.deepEqual(preview.preview.nextRuns, [due])
        assert.equal(preview.effective.workspace, 'folder-a'); assert.equal(preview.effective.independent, true)
        assert.deepEqual(preview.effective.attention, attention)
        await assert.rejects(invoke('schedule-preview', { task: 'tick', schedule: 'every 1h', attention }), /only for fresh/)
        for (const invalid of [{ attention: null }, { attention: { mode: 'always', criteria: 'x' } }, { maxToolCalls: -1 }, { timeoutMs: 0 }, { maxInferenceRequests: 1.5 }, { notification: { mode: 'always', sessionId: 'web:absent' } }]) {
          await assert.rejects(invoke('schedule-create', { ...config, ...invalid }))
        }
        assert.equal(requests.length + cron.listJobs().length + cron.workflow.inspect().definitions.length, 0)
        const { id, revision } = await invoke('schedule-create', config)
        const ref = { id, expectedRevision: revision }
        const read = async (id: string, context = ctx) => JSON.parse(await tool.execute({ action: 'read', id }, context))
        assert.deepEqual((await read('schedule:' + id)).nodes[0].job.attention, attention)
        assert.equal(cron.workflow.inspect().sources.find(s => s.id === id)?.nextAt, Date.parse(due))
        await assert.rejects(invoke('schedule-run', ref, { ...peer, admin: false }), /ownership/)
        const trial = await invoke('schedule-trial', ref, peer)
        await until(() => !cron.isRunning(id))
        const trialRun = cron.workflow.inspect().runs.find(r => r.id === trial.runId)!
        assert.equal(trialRun.output?.execution, 'completed'); assert.equal(trialRun.output?.notification, undefined)
        assert.equal(cron.nextJobRun(id), due); assert.equal(requests.length, 1)
        const archived = await store.readArchivedState!(trialRun.output!.sessionId!)
        assert.equal(archived?.automation?.config?.attention, undefined)
        assert.deepEqual((await read(trial.runId)).definition.nodes[0].job.attention, attention)
        assert.equal(archived?.workdir?.nodeId, 'child'); assert.notEqual(archived?.workspaceRoot, ctx.sessionId)
        const flowId = 'schedule:' + id
        const paused = JSON.parse(await tool.execute({ action: 'pause', id: flowId }, peer))
        assert.equal(cron.nextJobRun(id), null)
        const pausedPreview = await invoke('schedule-preview', { id, expectedRevision: paused.revision }, peer)
        assert.deepEqual(pausedPreview.preview.nextRuns, []); assert.deepEqual(pausedPreview.preview.ifEnabled, [due])
        const resumed = JSON.parse(await tool.execute({ action: 'resume', id: flowId }, peer))
        assert.equal(cron.nextJobRun(id), due)
        const change = { id, expectedRevision: resumed.revision, schedule: 'every 90m', once: false }
        await invoke('schedule-preview', change, peer)
        assert.equal(cron.nextJobRun(id), due)
        const updated = await invoke('schedule-update', change, peer)
        assert.equal(updated.effective.maxToolCalls, 3)
        assert.deepEqual(updated.effective.attention, attention)
        const reset = { id, expectedRevision: updated.revision, attention: null }
        assert.deepEqual((await invoke('schedule-preview', reset, peer)).effective.attention, { mode: 'never' })
        const run = await invoke('schedule-run', { id, expectedRevision: updated.revision }, peer)
        await until(() => !cron.isRunning(id))
        const output = cron.workflow.inspect().runs.find(r => r.id === run.runId)?.output
        assert.equal(output?.notification?.status, 'delivered')
        assert.deepEqual((await store.readArchivedState!(output!.sessionId!))?.automation?.config?.attention, attention)
        assert.equal(requests.length, 2)
        await manager.deleteSession(ctx.sessionId)
        const cleared = await invoke('schedule-update', reset, peer)
        assert.equal(cron.listJobs()[0].attention, undefined)
        assert.deepEqual(cleared.effective.attention, { mode: 'never' })
        assert.deepEqual(cleared.effective.notification, config.notification)
        assert.deepEqual((await read(run.runId, peer)).definition.nodes[0].job.attention, attention)
        const edited = await invoke('schedule-update', { id, expectedRevision: cleared.revision, task: 'Still independent', notification: null }, peer)
        await cron.runNow(id)
        assert.equal(requests.length, 3)
        assert.equal(cron.workflow.inspect().runs.at(-1)?.output?.execution, 'completed')
        await invoke('schedule-remove', { id, expectedRevision: edited.revision }, peer)
        assert.equal(cron.listJobs().length, 0)
        const timed = await invoke('schedule-create', { task: 'hold', schedule: 'every 1h', session: 'fresh',
          timeoutMs: 250, notification: { mode: 'on-failure' } }, peer)
        await cron.runNow(timed.id)
        const failure = cron.workflow.inspectRuns('schedule:' + timed.id)[0]
        assert.equal(failure.status, 'blocked')
        assert.equal(failure.output?.execution, 'timeout')
        assert.equal(failure.output?.notification?.status, 'delivered')
        assert.ok(failure.output?.sessionId?.startsWith('cron:'))
      } finally { await cron.stop(); await manager.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: fresh workflow overrides survive a timing patch and reach the provider without changing the origin`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const ctx = { sessionId: 'web:source', projectId: 'org-a', inputSource: 'user', signal: new AbortController().signal } as ExecutionContext
      const author = scheduleAuthoring(f.cron.workflow, f.cron, f.manager, name => name === 'general')
      try {
        await f.manager.start()
        await f.cron.start()
        await f.manager.buildSession(ctx.sessionId)
        const created = await author('schedule-create', {
          session: 'fresh', schedule: 'every 90m', task: 'daily check', model: 'scheduled-model', effort: 'high',
        }, ctx) as { id: string; revision: number }
        const patch = { id: created.id, expectedRevision: created.revision }
        await assert.rejects(author('schedule-update', { ...patch, model: 'unknown' }, ctx), /catalog/)
        await assert.rejects(author('schedule-update', { ...patch, effort: 'max' }, ctx), /does not support/)
        const updated = await author('schedule-update', { ...patch, schedule: 'every 45m' }, ctx) as { effective: { model: string; effort: string } }
        assert.equal(updated.effective.model, 'scheduled-model')
        assert.equal(updated.effective.effort, 'high')
        await f.cron.runNow(created.id)
        assert.deepEqual(f.requests.map(r => [r.model, r.effort]), [['scheduled-model', 'high']])
        const archived = await store.readArchivedState!(f.requests[0].sessionId)
        assert.equal(archived?.config?.model, 'scheduled-model')
        assert.equal(archived?.config?.reasoningEffort, 'high')
        assert.equal(f.manager.getSessionConfig(ctx.sessionId).model, undefined)
        assert.equal(f.manager.getSessionConfig(ctx.sessionId).reasoningEffort, undefined)
      } finally { await f.cron.stop(); await f.manager.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: split cron tools are dynamically discoverable and validate only their own arguments`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const base = new Tools(workspace)
      const importer = new ImportTool(new Map(), workspace)
      registerCronTools(importer, f.cron, f.manager, name => name === 'general', scheduleAuthoring(f.cron.workflow, f.cron, f.manager, name => name === 'general'))
      base.register(new InvokeTool(importer))
      const vfs = new VirtualFs()
      vfs.mount('v:tools', 'Tools', (path, ctx) => importer.readVirtual(path, ctx), (ctx, options) => importer.virtualEntries(ctx, options))
      base.register(new SearchTool(workspace, undefined, vfs))
      const tools = new SessionTools(base, workspace)
      const ctx = { tools, sessionId: 'web:source', projectId: 'org-a', inputSource: 'user', signal: new AbortController().signal } as ExecutionContext
      const invoke = (name: string, args: Record<string, unknown>) => tools.execute('invoke_tool', { name, args }, ctx)
      try {
        await f.manager.start()
        await f.cron.start()
        await f.manager.buildSession('web:source')
        await f.manager.buildSession('web:target')
        const names = ['cron_add', 'cron_list', 'cron_remove']
        assert.deepEqual(tools.activeDynamicTools(), [])
        assert.equal(await invoke('cron_list', {}), 'No scheduled jobs.')
        for (const space of ['glob:v:tools', 'glob:v:tools/cron']) {
          const result = requireToolText(await tools.execute('search', { space, query: '**/cron_*' }, ctx))
          assert.doesNotMatch(result, /Warning:/)
          const paths = result.split('\n')
          const contracts = (await Promise.all(paths.map(async path => JSON.parse((await vfs.resolve(path, ctx))!))))
            .filter(tool => tool.parameters)
          assert.deepEqual([...new Set(contracts.map(tool => tool.name))].sort(), names)
          assert(contracts.every(tool => !Object.hasOwn(tool.parameters.properties, 'action')))
          const add = contracts.find(tool => tool.name === 'cron_add')
          assert.match(add.description, /Cron.*current session.*Automation.*fresh/)
          assert.deepEqual(add.parameters.properties.session.enum, ['existing', 'fresh'])
          assert.deepEqual(add.parameters.required, ['schedule', 'task'])
        }
        assert(!tools.getDefinitions().some(tool => tool.function.name.startsWith('cron')))
        assert.equal(f.cron.listJobs().length, 0)
        for (const [name, args] of [
          ['cron_add', {}],
          ['cron_add', { action: 'add', schedule: 'every 1h', task: 'tick' }],
          ['cron_add', { schedule: 'every 1h', task: 'tick', session: 'isolated' }],
          ['cron_list', { schedule: 'every 1h' }],
          ['cron_remove', {}],
          ['cron_remove', { id: 'any', task: 'tick' }],
        ] as const) assert.match(requireToolText(await invoke(name, args)), /invalid arguments/)
        assert.equal(f.cron.listJobs().length, 0)
        const fresh = JSON.parse(requireToolText(await invoke('cron_add', {
          schedule: '0 9 * * *', timezone: 'Asia/Shanghai', session: 'fresh', task: 'Daily report', model: 'scheduled-model', effort: 'high',
          timeoutMs: 10000, maxToolCalls: 3, maxInferenceRequests: 2, attention: { mode: 'always' }, notification: { mode: 'on-failure' },
        })))
        assert.equal(fresh.effective.model, 'scheduled-model')
        assert.equal(fresh.effective.effort, 'high')
        assert.equal(fresh.effective.maxToolCalls, 3)
        assert.equal(fresh.effective.notification.mode, 'on-failure')
        assert.equal(fresh.effective.attention.mode, 'always')
        assert.equal(fresh.preview.timezone, 'Asia/Shanghai')
        assert.equal(fresh.preview.nextRuns.length, 3)
        assert.match(String(await invoke('cron_remove', { id: fresh.id, expectedRevision: fresh.revision })), /removed/)
        const args = { schedule: 'every 1h', task: 'tick', targetSessionId: 'web:target' }
        assert.match(requireToolText(await invoke('cron_add', args)), /Created job/)
        const job = f.cron.listJobs()[0]
        assert.match(requireToolText(await invoke('cron_list', {})), new RegExp(job.id))
        tools.resetDynamic()
        assert.match(String(await invoke('cron_remove', { id: job.id, expectedRevision: 1 })), /removed/)
        assert(f.manager.getSessionState('web:target'))
        assert.equal(await invoke('cron_list', {}), 'No scheduled jobs.')
        assert.match(requireToolText(await invoke('cron', { action: 'add', ...args })), /^Error:/)
        assert.equal(f.cron.listJobs().length, 0)

        assert.match(requireToolText(await invoke('cron_add', { ...args, once: true })), /Created job/)
        await f.cron.runNow(f.cron.listJobs()[0].id)
        await until(() => f.manager.getSessionState('web:target')?.executionStatus === 'completed')
        assert.equal(f.cron.listJobs().length, 0)
        assert(f.manager.getSessionState('web:target'))
        await f.cron.flush()
        assert.deepEqual(JSON.parse(await readFile(join(projectStoragePath(workspace, '.cron'), 'jobs.json'), 'utf8')).jobs, [])
      } finally { tools.resetDynamic(); await f.cron.stop(); await f.manager.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: existing targets are authorized before saving and rechecked before each tick`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.manager.start()
        await f.cron.start()
        await f.manager.buildSession('web:source')
        await f.manager.buildSession('web:target')
        await f.manager.buildSession('web:reader', undefined, { agentType: 'reader' })
        await f.manager.buildSession('cron:task', undefined, { mode: 'task' })
        const tool = new CronAddTool(f.cron, f.manager, name => name === 'general')
        const ctx = { sessionId: 'web:source', projectId: 'org-a', inputSource: 'user', signal: new AbortController().signal } as ExecutionContext
        const add = { schedule: 'every 1h', task: 'tick', targetSessionId: 'web:target' }
        await assert.rejects(tool.save({ ...add, targetSessionId: 'web:missing' }, ctx), /must already exist/)
        assert.equal(f.manager.getSessionState('web:missing'), null)
        await assert.rejects(tool.save({ ...add, targetSessionId: 'cron:task' }, ctx), /durable/)
        await assert.rejects(tool.save(add, { ...ctx, sessionId: 'cron:task' }), /durable/)
        await assert.rejects(tool.save(add, { ...ctx, sessionId: 'web:reader' }), /permission to message/)
        assert.match(await tool.save(add, { ...ctx, projectId: 'other' }), /another Project/)
        const target = f.manager.getSessionState('web:target')!
        target.projectId = 'other'
        await assert.rejects(tool.save(add, ctx), /this Project/)
        target.projectId = 'org-a'
        for (const args of [
          { urgency: 'invalid' }, { debounce_ms: 10 }, { urgency: 'debounce', debounce_ms: 0 },
          { urgency: 'debounce', debounce_ms: Infinity },
          { session: 'fresh', targetSessionId: undefined, urgency: 'silent' },
          { session: 'fresh', targetSessionId: undefined, debounce_ms: 10 },
        ]) assert.match(await tool.save({ ...add, ...args }, ctx), /^Error:/)
        assert.equal(f.cron.listJobs().length, 0)

        for (const urgency of ['queue', 'steering', 'next-step', 'debounce', 'silent']) {
          assert.match(await tool.save({ ...add, urgency, ...(urgency === 'debounce' ? { debounce_ms: 42 } : {}) }, ctx), /Created job/)
        }
        assert.deepEqual(f.cron.listJobs().map(job => job.event?.delivery), [
          { urgency: 'queue' }, { urgency: 'steering' }, { urgency: 'next-step' }, { urgency: 'debounce', debounceMs: 42 }, { urgency: 'silent' },
        ])
        const job = f.cron.listJobs()[0]
        const source = f.manager.getSessionState('web:source')!
        source.agentType = 'reader'
        await assert.rejects(f.dispatcher.dispatch(job, ctx.signal), /permission to message/)
        source.agentType = 'general'
        target.projectId = 'other'
        await assert.rejects(f.dispatcher.dispatch(job, ctx.signal), /this Project/)
        target.projectId = 'org-a'
        target.mode = 'task'
        await assert.rejects(f.dispatcher.dispatch(job, ctx.signal), /durable/)
        target.mode = 'session'
        assert.deepEqual(f.events, [])
        await f.dispatcher.dispatch(job, ctx.signal)
        await until(() => target.executionStatus === 'completed')
        assert.deepEqual(f.events, ['web:target'])
        await f.manager.deleteSession('web:target')
        await assert.rejects(f.dispatcher.dispatch(job, ctx.signal), /must already exist/)
        assert.equal(f.manager.getSessionState('web:target'), null)
        await f.manager.buildSession('web:target')
        await f.manager.deleteSession('web:source')
        await assert.rejects(f.dispatcher.dispatch(job, ctx.signal), /must already exist/)
        assert.equal(f.events.length, 1)
      } finally { await f.cron.stop(); await f.manager.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: scoped read-only automation API paginates historical runs and narrowly migrates legacy addresses`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const legacy = 'heartbeat:reflector-1750000000000'
      for (const job of Object.values(LEARNING_AUTOMATIONS)) {
        const sessionId = `heartbeat:${job.agentType}-1750000000000`
        await store.saveState(sessionId, { sessionId, segmentIndex: 0, agentType: job.agentType })
      }
      await store.saveState('web:not-legacy', { sessionId: 'web:not-legacy', segmentIndex: 0, agentType: 'reflector', description: 'Self reflection' })
      const f = fixture(workspace, store)
      try {
        await f.manager.start()
        await f.cron.start()
        const migrated = await store.getState(legacy)
        assert.equal(migrated!.automation!.jobId, 'learning:reflector')
        assert.equal(migrated!.automationVersion, 1)
        assert.equal(f.manager.getSessionState('web:not-legacy')!.automation, undefined)
        const graph = await (await f.app.request('/api/sessions/graph')).json()
        for (const job of Object.values(LEARNING_AUTOMATIONS)) {
          const row = graph.sessions.find((row: { sessionId: string }) => row.sessionId === `heartbeat:${job.agentType}-1750000000000`)
          assert.equal(row.automation.jobId, job.id)
          assert.equal(row.automation.contextMode, 'fresh')
          assert.equal(row.automation.config.source, 'learning')
          assert.equal(row.automation.legacy, true)
        }
        await f.manager.buildSession('heartbeat:reflector-1750000000001', undefined, { agentType: 'reflector' })
        assert.equal(resolveAutomationSession(f.manager.getSessionState('heartbeat:reflector-1750000000001')!), undefined)
        const jobId = f.cron.addJob({ schedule: 'every 1h', name: 'Scheduled job', task: 'work', session: 'fresh' })
        f.cron.addJob({ schedule: 'every 1h', task: 'not listed', session: 'existing', target: { sessionId: 'web:not-legacy' } })
        const neverRun = f.cron.addJob({ schedule: 'every 1h', name: 'No runs yet', task: 'new', session: 'fresh', enabled: false })
        for (let i = 0; i < 3; i++) await f.cron.runNow(jobId)
        const all = await (await f.app.request(`/api/automations/${jobId}/runs`)).json()
        assert.equal(all.total, 3)
        assert(all.runs.every((run: { status: string }) => run.status === 'completed'))
        const page = await (await f.app.request(`/api/automations/${jobId}/runs?offset=1&limit=1`)).json()
        assert.deepEqual(page, { runs: [all.runs[1]], total: 3, offset: 1 })
        const exhausted = await (await f.app.request(`/api/automations/${jobId}/runs?offset=100`)).json()
        assert.deepEqual(exhausted, { runs: [], total: 3, offset: 100 })
        assert.equal((await f.app.request(`/api/automations/${jobId}/runs?limit=101`)).status, 400)
        assert.equal((await f.app.request(`/api/automations/${jobId}/runs?offset=-1`)).status, 400)
        assert.equal((await f.app.request('/api/automations/foreign-job/runs')).status, 404)
        assert.equal((await f.app.request('/api/automations', { method: 'POST' })).status, 404)
        f.cron.removeJob(jobId)
        const summaries = (await (await f.app.request('/api/automations')).json()).automations
        assert.equal(summaries.length, 5)
        assert.equal(summaries.find((s: { id: string }) => s.id === jobId).enabled, false)
        assert.equal(summaries.find((s: { id: string }) => s.id === neverRun).enabled, false)
        const historical = await (await f.app.request('/api/automations/learning%3Areflector/runs')).json()
        assert.equal(historical.total, 1)
        assert.equal(historical.runs[0].status, 'unknown')
        const other = new Hono()
        registerAutomationRoutes(other, { listJobs: () => [] } as unknown as import('./service.ts').CronService, {
          automationFeatureStates: () => f.manager.automationFeatureStates(), querySessionHistoryStates: (query: Parameters<SessionManager['querySessionHistoryStates']>[0]) => f.manager.querySessionHistoryStates(query), listHistoryStates: () => f.manager.listHistoryStates(), listSessions: () => f.manager.listSessions(), getSessionState: (id: string) => f.manager.getSessionState(id),
        } as SessionManager, 'org-b')
        assert.deepEqual(await (await other.request('/api/automations')).json(), { automations: [] })
        assert.equal((await other.request(`/api/automations/${jobId}/runs`)).status, 404)
      } finally { await f.cron.stop(); await f.manager.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: fresh execution stays running until terminal state, stop aborts and drains it`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      try {
        await f.manager.start()
        await f.cron.start()
        const id = f.cron.addJob({ schedule: 'every 1h', session: 'fresh', task: 'hold' })
        const run = f.cron.runNow(id)
        await until(() => f.requests.length === 1)
        const repeated = f.cron.runNow(id)
        const running = await (await f.app.request(`/api/automations/${id}/runs`)).json()
        assert.equal(running.runs[0].status, 'running')
        await f.cron.stop()
        await Promise.all([run, repeated])
        assert.equal(f.requests.length, 1)
        assert.equal(f.requests[0].signal.aborted, true)
        assert.equal((await f.manager.readSessionState(f.requests[0].sessionId))!.executionStatus, 'cancelled')
        const ended = await (await f.app.request(`/api/automations/${id}/runs`)).json()
        assert.equal(ended.runs[0].status, 'cancelled')
      } finally { await f.cron.stop(); await f.manager.stop(); store.close?.() }
    })
  })

  test(`${Store.name}: fresh offline workdir fails without falling back to its Main display path`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { remoteOnline: false })
      try {
        await f.manager.start()
        await f.cron.start()
        await f.manager.buildSession('web:origin', undefined, {
          folderId: 'folder-a', workdir: { version: 2, nodeId: 'remote-a', workdirId: 'folder-a', displayPathSnapshot: workspace },
        })
        const tool = new CronAddTool(f.cron, f.manager, name => name === 'general')
        const ctx = { sessionId: 'web:origin' } as ExecutionContext
        assert.match(await tool.save({ schedule: 'every 1h', task: 'offline', session: 'fresh' }, ctx), /Created job/)
        const job = f.cron.listJobs()[0]
        await f.cron.runNow(job.id)
        const runs = await (await f.app.request(`/api/automations/${job.id}/runs`)).json()
        assert.equal(runs.runs[0].status, 'failed')
        assert.equal(f.requests.length, 0)
        assert.equal((await f.manager.readSessionState(runs.runs[0].sessionId))!.workdir!.nodeId, 'remote-a')
        assert.match(await tool.save({ schedule: 'every 1h', task: 'foreign', session: 'fresh' },
          { sessionId: 'foreign:origin' } as ExecutionContext), /originating session is unavailable/)
      } finally { await f.cron.stop(); await f.manager.stop(); store.close?.() }
    })
  })
}

test('invalid modes and incompatible arguments are rejected before persistence', async () => {
  await withTempWorkspace(async workspace => {
    await mkdir(projectStoragePath(workspace, '.cron'), { recursive: true })
    await writeFile(join(projectStoragePath(workspace, '.cron'), 'jobs.json'), JSON.stringify({ version: 1, ownershipVersion: 2, jobs: [
    ] }))
    const cron = new CronService(workspace)
    try {
      await cron.start()
      assert.deepEqual(cron.listJobs(), [])
      assert.throws(() => cron.addJob({ schedule: 'every 1h', session: 'typo' as 'fresh' }), /Invalid cron job/)
      assert.throws(() => cron.addJob({ schedule: 'every 1h', session: 'existing' }), /Invalid cron job/)
      assert.throws(() => cron.addJob({ schedule: 'every 1h', session: 'fresh', target: { sessionId: 'web:origin' } }), /Invalid cron job/)
      assert.throws(() => cron.addJob({ schedule: 'invalid schedule', session: 'fresh' }))
      const tool = new CronAddTool(cron, undefined, name => name === 'general')
      const ctx = { sessionId: 'web:origin' } as ExecutionContext
      for (const session of ['typo', 'origin', 'isolated']) {
        assert.match(await tool.save({ schedule: 'every 1h', task: 'x', session }, ctx), /session must/)
      }
      const add = { schedule: 'every 1h', task: 'x' }
      assert.match(await tool.save({ ...add, isolated: true }, ctx), /isolated is not supported/)
      assert.match(await tool.save({ ...add, targetSessionId: ' ' }, ctx), /targetSessionId must/)
      assert.match(await tool.save({ ...add, session: 'fresh', targetSessionId: 'web:peer' }, ctx), /only for existing/)
      assert.match(await tool.save({ ...add, agentType: 'general' }, ctx), /only for fresh/)
      assert.match(await tool.save(add, ctx), /scheduling is unavailable/)
      assert.match(await tool.save({ schedule: 'every 1h', task: 'x', session: 'fresh', agentType: 'missing' }, ctx), /unknown agent type/)
      assert.equal(JSON.parse(await readFile(join(projectStoragePath(workspace, '.cron'), 'jobs.json'), 'utf8')).jobs.length, 0)
    } finally { await cron.stop() }
  })
})

// A completed model turn alone does not admit an active conversation to learning.
async function markLearningSourceQuiet(manager: SessionManager) {
  await until(() => !manager.isSessionBusy('web:origin'))
  const source = manager.getSessionState('web:origin')!
  source.lastActivityAt = new Date(Date.now() - 25 * 3_600_000).toISOString()
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) test(`${Store.name}: learning persists verified outcomes, skips empty downstream work and resumes bounded progress`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store, { learningReceipt: true })
      const runtime = new LearningRuntime(f.manager, 'org-a')
      f.tools.register(new LearningTools(runtime).result)
      const outcomeApp = new Hono()
      registerAutomationRoutes(outcomeApp, f.cron, f.manager, 'org-a', id => runtime.ledger.outcome(id))
      const scope = createProjectScope('org-a')
      const config = { reflectIntervalMs: 3600000, encapsulateIntervalMs: 3600000, soulIntervalMs: 3600000 }
      const learning = new LearningService(f.bus, scope, {
        reflector: (signal, job, accepted, manual) => runtime.run('reflector', signal, job, accepted, f.dispatcher, manual),
        encapsulator: (signal, job, accepted, manual) => runtime.run('encapsulator', signal, job, accepted, f.dispatcher, manual),
        soulReflector: (signal, job, accepted, manual) => runtime.run('soulReflector', signal, job, accepted, f.dispatcher, manual),
      }, config, f.cron, id => f.manager.getSessionState(id)?.automation?.config?.source === 'learning', runtime.ledger)
      try {
        await f.manager.start()
        await f.cron.start()
        learning.update(config)
        assert.deepEqual(f.cron.listJobs().map(j => j.id), [LEARNING_AUTOMATIONS.encapsulator.id, LEARNING_AUTOMATIONS.soulReflector.id])
        await assert.rejects(f.cron.runNow('learning:reflector'), /Unknown/)
        assert.equal(f.requests.length, 0)
        await f.manager.deliver('web:origin', input('User activity'))
        await until(() => f.manager.getSessionState('web:origin')?.executionStatus === 'completed')
        assert.deepEqual(await runtime.sources(new AbortController().signal), [])
        await markLearningSourceQuiet(f.manager)
        const initialCount = (await runtime.sources(new AbortController().signal))[0].end
        // Seed historical receipts through the old protocol, not a live schedule.
        await runtime.run('reflector', new AbortController().signal, undefined, undefined, f.dispatcher, true)
        // A successful learning_result is terminal: no extra model inference follows the receipt.
        assert.equal(f.requests.length, 2)
        assert.equal(learning.status().pipelines.reflector.pending, false)
        assert.equal(learning.status().pipelines.encapsulator.pending, true)
        assert.equal(learning.status().pipelines.soulReflector.pending, true)
        await f.cron.runNow('learning:encapsulator')
        await f.cron.runNow('learning:soul-reflector')
        assert.equal(f.requests.length, 2)
        const learningRuns = f.manager.listSessions().map(row => f.manager.getSessionState(row.sessionId)!)
          .filter(state => state.automation?.config?.source === 'learning')
        assert.equal(learningRuns.length, 1)
        for (const state of learningRuns) {
          assert.match(state.automation!.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
          assert.equal(state.sessionId, `cron:${state.automation!.runId}`)
          const listing = await (await f.app.request(`/api/sessions/${encodeURIComponent(state.sessionId)}/files`)).json()
          assert.deepEqual(listing.workdir, { kind: 'local', displayPath: workspace, scope: 'home' })
        }
        const result = await (await outcomeApp.request('/api/automations/learning:reflector/runs')).json()
        assert.equal(result.runs[0].status, 'completed')
        assert.equal(result.runs[0].learning.status, 'no_change')
        const restored = new LearningRuntime(f.manager, 'org-a').ledger
        assert.equal(restored.outcome(learningRuns[0].sessionId)?.status, 'no_change')
        const profiles = new AutomationProfileService(f.cron, f.manager, 'org-a', undefined, Date.now,
          id => restored.outcome(id), { batches: pipeline => restored.profileBatches(pipeline) })
        const profile = await profiles.query('learning:reflector', undefined, '7d')
        assert.equal(profile?.learningOutcomes?.no_change, 1)
        assert.equal(profile?.learningBatches?.acknowledged, 1)
        assert.equal(profile?.learningBatches?.artifacts, 0)
        const command = createLearnCommand(f.manager, pipeline => learning.trigger(pipeline))
        const ctx = {} as Parameters<typeof command.execute>[0]
        assert.match(await command.execute(ctx, 'reflector'), /retired/)
        assert.equal(f.requests.length, 2)
        await f.manager.deliver('web:origin', input('More user activity'))
        await until(() => f.requests.length === 3 && f.manager.getSessionState('web:origin')?.executionStatus === 'completed')
        await markLearningSourceQuiet(f.manager)
        await runtime.run('reflector', new AbortController().signal, undefined, undefined, f.dispatcher, true)
        assert.match(JSON.stringify(f.requests.at(-1)!.messages), new RegExp(`messages \\[${initialCount},`))
        learning.update({ ...config, enabled: false })
        assert.equal(f.cron.listJobs().every(job => job.enabled === false), true)
        assert.match(await command.execute(ctx, 'encapsulator'), /No new activity/)
        await until(() => !learning.status().pipelines.encapsulator.dispatching)
        assert.equal(f.cron.listJobs().length, 2)
        await learning.stop()
        assert.equal(f.cron.listJobs().length, 0)
      } finally { await learning.stop(); await f.cron.stop(); await f.manager.stop(); (store as SessionStore).close?.(); scope.close() }
  })
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: completed runs with failed writes remain blocked and original provider errors back off only their batch`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const settings = { learningReceipt: true, failedLearningWrite: true, providerError: '' }
      const f = fixture(workspace, store, settings)
      const runtime = new LearningRuntime(f.manager, 'org-a')
      f.tools.register(new LearningTools(runtime).result)
      f.tools.register({ name: 'write', description: 'Fixture write failure', parameters: { type: 'object', properties: {} },
        async execute() { throw new Error('Synthetic failed memory write') } })
      try {
        await f.manager.start()
        await f.manager.deliver('web:origin', input('Review an explicit user goal'))
        await until(() => f.manager.getSessionState('web:origin')?.executionStatus === 'completed')
        await markLearningSourceQuiet(f.manager)
        await assert.rejects(runtime.run('reflector', new AbortController().signal), /Unresolved learning tool failure/)
        const batch = runtime.ledger.pending('reflector')!
        const id = batch.attempts.at(-1)!
        assert.equal(f.manager.getSessionState(id)?.executionStatus, 'completed')
        assert.equal(runtime.ledger.outcome(id)?.status, 'blocked')
        assert.equal(runtime.ledger.cursor(batch.sources[0]), 0)
        assert.equal(runtime.ledger.logsFor('encapsulator').length, 0)
        assert.equal(await runtime.run('reflector', new AbortController().signal), false)
        assert(runtime.ledger.batch(batch.id).retry!.notBefore > Date.now())
        settings.providerError = 'Copilot 400 model_not_supported'
        await assert.rejects(runtime.run('reflector', new AbortController().signal, undefined, undefined, undefined, true), error =>
          error instanceof LearningRunError && !error.retryable && error.message.includes('model_not_supported'))
        const failed = runtime.ledger.pending('reflector')!.attempts.at(-1)!
        assert.match((await f.manager.getExecutionResult(failed))?.error ?? '', /model_not_supported/)
        const restored = new LearningRuntime(f.manager, 'org-a').ledger
        assert.match(restored.outcome(failed)?.summary ?? '', /model_not_supported/)
        const profiles = new AutomationProfileService(f.cron, f.manager, 'org-a', undefined, Date.now,
          id => restored.outcome(id), { batches: pipeline => restored.profileBatches(pipeline) })
        const profile = await profiles.query('learning:reflector')
        assert.equal(profile?.executionOutcomes?.completed, 1)
        assert.equal(profile?.executionOutcomes?.failed, 1)
        assert.equal(profile?.learningOutcomes?.blocked, 2)
        assert.equal(profile?.learningBatches?.touched, 1)
        assert.equal(profile?.learningBatches?.retried, 1)
        assert.equal(profile?.learningBatches?.backlog.pending, 1)
        assert.doesNotMatch(JSON.stringify(profile), /model_not_supported|Synthetic failed memory write/)
      } finally { await f.manager.stop(); store.close?.() }
    })
  })
}

test('manual learning returns a live run link on admission, joins an existing run, and remains abortable', async () => {
    await withTempWorkspace(async workspace => {
      const store = new JsonlSessionStore(join(workspace, 'sessions'))
      await store.init()
      const f = fixture(workspace, store)
      const scope = createProjectScope('org-a')
      const learning = new LearningService(f.bus, scope, {
        reflector: async () => false,
        encapsulator: (signal, job, accepted) => f.dispatcher.dispatch(job, signal, 'hold', accepted),
        soulReflector: async () => false,
      }, { enabled: false, reflectIntervalMs: 3600000, encapsulateIntervalMs: 3600000, soulIntervalMs: 3600000 }, f.cron)
      try {
        await f.manager.start()
        await f.cron.start()
        const command = createLearnCommand(f.manager, pipeline => learning.trigger(pipeline))
        const ctx = {} as Parameters<typeof command.execute>[0]
        const first = await command.execute(ctx, 'dreaming')
        assert.match(first, /Session: cron:/)
        await until(() => f.requests.length === 1)
        assert.equal(learning.status().pipelines.encapsulator.dispatching, true)
        assert(learning.status().pipelines.encapsulator.lastDispatchedAt)
        assert.equal(await command.execute(ctx, 'encapsulator'), first)
        assert.equal(f.requests.length, 1)
        assert.equal(f.manager.getSessionState(f.requests[0].sessionId)!.executionStatus, 'running')
        await learning.stop()
        assert.equal(f.requests[0].signal.aborted, true)
        assert.equal((await f.manager.readSessionState(f.requests[0].sessionId))!.executionStatus, 'cancelled')
      } finally { await learning.stop(); await f.cron.stop(); await f.manager.stop(); scope.close() }
  })
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: deletion carries automation identity even when observer has never loaded that run`, async () => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions')); await store.init()
      const automation = { jobId: 'old-job', name: 'Old job', runId: 'older', contextMode: 'fresh' as const, startedAt: '2026-01-01T00:00:00.000Z' }
      const legacy: SessionState = { sessionId: 'cron:legacy-older', projectId: 'org-a', ownershipVersion: 2, physicalIdVersion: 2, segmentIndex: 0, mode: 'task', executionStatus: 'completed', automation }
      await store.saveState(legacy.sessionId, legacy)
      for (const [index, time] of ['2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z'].entries()) {
        const state: SessionState = { ...legacy, sessionId: `cron:archived-${index}`, executionId: `execution-${index}`, automationCallerSettled: true,
          automation: { ...automation, runId: `archived-${index}`, startedAt: time },
          statePersistence: { version: 1, kind: 'fresh-automation', jobId: automation.jobId } }
        await store.saveState(state.sessionId, state); await store.archiveState!(state)
      }
      const f = fixture(workspace, store)
      let changes = 0, foreign = 0
      // Deliberately omit all identities: models a pane which never read this run.
      const stop = watchAutomationSessions(f.bus, { projectId: 'org-a', initial: [], state: id => f.manager.getSessionState(id), changed: () => { changes++ } })
      const stopForeign = watchAutomationSessions(f.bus, { projectId: 'org-b', initial: [], state: () => null, changed: () => { foreign++ } })
      try {
        await f.manager.start()
        const representatives = await f.manager.automationFeatureStates()
        assert.equal(representatives.filter(state => state.statePersistence).length, 1)
        const before = await f.manager.querySessionHistoryStates({ projectId: 'org-a', jobId: 'old-job' })
        // Archive-only old/non-representative runs cannot currently be deleted through any caller.
        await assert.rejects(f.manager.deleteSession('cron:archived-0'), /Fresh automation history deletion is not supported/)
        assert.equal(changes, 0)
        assert.equal((await f.manager.querySessionHistoryStates({ projectId: 'org-a', jobId: 'old-job' })).total, before.total)
        assert.deepEqual(await f.manager.deleteSession(legacy.sessionId), [legacy.sessionId])
        assert.equal(changes, 1, 'Precise deletion identity refreshes history without polling or cached state')
        assert.equal(foreign, 0)
        assert.equal((await f.manager.querySessionHistoryStates({ projectId: 'org-a', jobId: 'old-job' })).total, before.total - 1)
      } finally { stop(); stopForeign(); await f.manager.stop(); await f.cron.stop(); store.close?.() }
    })
  })
}
