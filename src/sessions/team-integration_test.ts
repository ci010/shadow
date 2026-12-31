import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Bus } from '../bus/bus.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { SubagentTool } from '../tools/subagent.ts'
import { TaskTool } from '../tools/task.ts'
import { createBgTasksHandler, createSessionsHandler } from '../vfs/mounts.ts'
import type { BackgroundTaskManager } from '../agent/background-task.ts'
import type { ChannelManager } from '../channels/manager.ts'
import type { AgentTypesManager } from '../agent/types/manager.ts'
import { physicalSessionId } from './session-identity.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

type Notice = Parameters<SessionManagerDeps['events']['emit']>[0]

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: a persistent member revises the active assignment before taking queued work`, async () => withTempWorkspace(async root => {
    const store = new Store(join(root, 'sessions'))
    await store.init()
    const tools = new Tools(root)
    const inbox: Notice[] = []
    const reports = ['Draft totals', 'Corrected totals', 'Forecast ready']
    const turns: string[] = []
    const provider: LLMProvider = {
      name: 'fixture', listModels: () => ['fixture'],
      async chat(messages, defs) {
        const content = reports[turns.length]
        turns.push(JSON.stringify(messages))
        assert.ok(content, 'unexpected extra inference')
        assert.ok(defs?.some(def => def.function.name === 'report'))
        return { content: null, toolCalls: [{ id: crypto.randomUUID(), name: 'report', arguments: { content } }] }
      },
    }
    const projectId = 'fixture-project'
    const manager = new SessionManager({
      workspace: root, store, projectId, bus: new Bus(), provider, tools,
      events: { emit: async (event: Notice) => { inbox.push(event) } },
      backgroundTasks: { listTasks: () => [], detachSessionOutput: () => {} },
      agentTypes: { resolve: (name: string) => ({ name, description: '', prompt: '', source: 'builtin', defaultMode: 'session' }) },
      handoffManager: { shouldHandoff: () => false, getContextPolicy: () => undefined },
      context: { buildSystemPromptDetails: async () => ({ systemPrompt: 'fixture', sections: [] }) },
      getLlmRuntimeConfig: () => ({ model: 'fixture', reasoningEffort: 'medium', contextWindow: 128000, temperature: 0 }),
    } as unknown as SessionManagerDeps)
    const parent = 'web:chat-team-owner', other = 'web:chat-other-owner'
    function context(sessionId: string): ExecutionContext {
      return {
        sessionId, projectId, physicalSessionId: physicalSessionId(manager.getSessionState(sessionId)!),
        channel: 'web', chatId: sessionId.slice(4), senderId: 'owner', messageId: crypto.randomUUID(),
        tools: new SessionTools(tools, root), signal: new AbortController().signal,
      }
    }
    async function submission(taskId: string, index: number) {
      const reviews = () => inbox.filter(event => event.type === 'subagent-review-requested')
      const deadline = Date.now() + 5000
      while (!reviews()[index] && Date.now() < deadline) await delay(10)
      const notice = reviews()[index]
      assert.ok(notice, `missing review for ${taskId}; turns=${turns.length}, events=${JSON.stringify(inbox)}`)
      assert.equal(notice.targetSessionId, parent)
      const task = await manager.taskAction(parent, taskId, 'read')
      assert.equal(task.status, 'in_review')
      assert.equal(task.creatorSessionId, parent)
      assert.equal(task.workflow?.submission?.content, reports[index])
      return task.revision
    }
    try {
      await manager.start()
      for (const id of [parent, other]) await manager.buildSession(id, undefined, { mode: 'session', agentType: 'general' })
      const types = { resolve: (name: string) => ({ name, defaultMode: 'session' }) } as unknown as AgentTypesManager
      tools.register(new SubagentTool(new Bus(), manager, types, {} as ChannelManager))
      tools.register(new TaskTool(manager))
      const ctx = { ...context(parent), toolCallName: 'delegate', toolCallId: 'first' }
      const request = { task: 'Compute totals', title: 'Analyst', description: 'Quarterly reporting', persistent: true }
      const first = JSON.parse(String(await tools.execute('delegate', request, ctx)))
      assert.deepEqual(JSON.parse(String(await tools.execute('delegate', request, ctx))), first)
      assert.equal(first.model, 'fixture')
      assert.equal(first.effort, 'medium')
      const { sessionId, taskId } = first
      assert.ok(sessionId && taskId && first.executionId)
      const draft = await submission(taskId, 0)
      const saved = await store.getState(sessionId)
      assert.equal(saved?.mode, 'session')
      assert.equal(saved?.teamParentSessionId, parent)
      assert.ok(saved?.team)
      const sessions = createSessionsHandler(manager)
      const roster = await sessions.read('team', context(parent))
      assert.match(roster, /Quarterly reporting/)
      assert.match(roster, /in_review/)
      assert.doesNotMatch(roster, /Compute totals|Draft totals/)
      assert.deepEqual(manager.teamRoster(parent, 'foreign-project'), [])
      assert.doesNotMatch(await sessions.read('team', context(other)), /Analyst/)
      const bg = createBgTasksHandler({ listTasks: () => [], assertOwner: () => {} } as unknown as BackgroundTaskManager, manager)
      assert.equal(JSON.parse(await bg.read(taskId, context(parent))).status, 'in_review')
      await assert.rejects(async () => bg.read(taskId, context(other)), /not found/)
      assert.equal(manager.canSendSessionMessage(other, sessionId), false)
      assert.equal(manager.canSendSessionMessage(parent, sessionId), true)
      assert.throws(() => manager.assertCanScheduleSession(other, sessionId), /does not accept/)
      await assert.rejects(manager.delegateTeam(context(other), { sessionId, task: 'Unrelated', executionKey: 'team-other' }))
      await assert.rejects(manager.reviewTask(other, taskId, draft, 'pass', 'Not the owner'))

      await assert.rejects(manager.deleteSession(parent), /persistent team/)
      await assert.rejects(manager.deleteSession(sessionId), /team delegations/)
      const removed = await manager.delegateTeam(context(parent), { sessionId, task: 'Will cancel', executionKey: 'cancel-me' })
      await assert.rejects(manager.cancelTeamTask(context(other), removed.taskId), /unavailable/)
      assert.equal(await manager.cancelTeamTask(context(parent), removed.taskId), 'cancelled')
      // A restart must preserve the review and not run the cancelled input.
      await manager.stop()
      await manager.start()
      assert.equal((await manager.taskAction(parent, taskId, 'read')).status, 'in_review')
      assert.equal((await manager.taskAction(parent, removed.taskId, 'read')).status, 'cancelled')
      assert.equal(turns.length, 1)
      const second = await manager.delegateTeam(context(parent), { sessionId, task: 'Prepare forecast', executionKey: 'team-second' })
      const [member] = manager.teamRoster(parent, projectId)
      assert.deepEqual([member.sessionId, member.taskId, member.queued, member.model, member.effort], [sessionId, taskId, 1, 'fixture', 'medium'])
      assert.equal(second.sessionId, sessionId)
      assert.equal(second.model, first.model)
      assert.equal(second.effort, first.effort)
      assert.equal((await store.getState(sessionId))?.description, request.description)
      assert.notEqual(second.taskId, taskId)
      assert.notEqual(second.executionId, first.executionId)
      assert.equal(turns.length, 1)
      await manager.reviewTask(parent, taskId, draft, 'changes_requested', 'Include refunds')
      const corrected = await submission(taskId, 1)
      assert.ok(corrected > draft)
      assert.match(turns[1], /Include refunds/)
      await assert.rejects(manager.reviewTask(parent, taskId, draft, 'pass', 'Stale verdict'))
      assert.equal((await manager.taskAction(parent, taskId, 'read')).status, 'in_review')
      assert.equal(turns.length, 2)

      const verdict = await tools.execute('task', { action: 'review', taskId, revision: corrected, outcome: 'pass', content: 'Totals verified' }, context(parent))
      assert.equal(JSON.parse(String(verdict)).workflow.terminal, 'passed')
      const forecast = await submission(second.taskId, 2)
      assert.equal((await manager.taskAction(parent, taskId, 'read')).status, 'closed')
      assert.match(turns[2], /Prepare forecast/)
      assert.match(turns[2], /Corrected totals/, 'reused member retains the previous conversation')
      await manager.reviewTask(parent, second.taskId, forecast, 'pass', 'Forecast verified')
      assert.equal((await manager.taskAction(parent, second.taskId, 'read')).status, 'closed')
      assert.equal(turns.length, 3)
      const details = await manager.getSessionDetails(sessionId, undefined, undefined, 'heading')
      const turnIds = (await manager.taskAction(parent, taskId, 'read')).submissions.map(s => s.artifactRef.split('#').at(-1)!)
      assert.equal(details?.teamReviews?.[turnIds[0]], 'changes')
      assert.equal(details?.teamReviews?.[turnIds[1]], 'passed')
      assert.equal(Object.keys(details!.teamReviews!).length, 3)
      assert.doesNotMatch(JSON.stringify(details!.teamReviews), /team:|Compute totals|Corrected totals/)
      assert.equal(manager.teamRoster(parent, projectId)[0].status, 'idle')
      await manager.deleteSession(sessionId)
      assert.deepEqual(manager.teamRoster(parent, projectId), [])
    } finally {
      await manager.stop()
      store.close()
    }
  }))
}
