import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotDeployments } from './deployments.ts'
import { DirectoryBots, DirectoryBotService } from './runtime.ts'
import { botConversationPolicies } from '../channels/bot-policies.ts'
import { BotInstanceStore } from '../channels/bot-store.ts'
import { channelInputFixture } from '../testing/channel-input.ts'
import { Bus } from '../bus/bus.ts'
import { SessionManager } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { AgentTypesManager } from '../agent/types/manager.ts'
import { ContextBuilder } from '../agent/context/builder.ts'
import { IdentityManager } from '../agent/identity.ts'
import { EventService } from '../events/service.ts'
import { BackgroundTaskManager } from '../agent/background-task.ts'
import { HandoffManager } from '../sessions/handoff/manager.ts'
import { Tools } from '../tools/registry.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { AgentApp, type AgentOptions } from '../agent/app.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) test(`QQ real Service loop reads host Skills and paged resources without gaining tools (${Store.name})`, async () => {
  await withTempWorkspace(async workspace => {
    const projectId = 'p', bots = new BotInstanceStore({ projectId, path: join(workspace, 'bots.json') })
    const bot = bots.create('qq', 'support', { appId: 'synthetic', secret: 'synthetic', enabled: true })
    const deployments = new BotDeployments({ projectId, directory: join(workspace, 'deployments'), runGit: async () => { throw new Error('No git') } })
    const directory = new DirectoryBots(deployments)
    const frozen = deployments.freeze({ 'BOT.md': '---\nid: support\nconfig: bot.json\nmode: service\nmodel: fixture\n---\nRead instructions as needed.', 'bot.json': JSON.stringify({ tools: [], allowedModules: [], bindings: [{ platform: 'qq', botInstanceId: bot.id, conversationId: 'group:one', tools: ['read'], allowFrom: ['member'] }] }) })
    await deployments.deploy({ id: 'support', source: { folderId: 'fixture', directory: '' }, ...frozen })
    const policy = new DirectoryBotService({ projectId, workspace, folders: { get: () => undefined, requireAvailable: async () => { throw new Error('No folders') }, acquireAccess: () => () => {} } }, directory)
    const bus = new Bus(), agents = new AgentTypesManager(workspace); await agents.load()
    const tools = new Tools(workspace)
    tools.register({ name: 'exec', description: 'private', parameters: { type: 'object', properties: {} }, execute: async () => assert.fail('escape') })
    const context = new ContextBuilder(workspace); context.register({ name: 'private', getPromptSection: () => 'PRIVATE_CONTEXT' })
    const calls: Array<{ prompt: string; tools: string[] }> = []
    const provider: LLMProvider = { name: 'fixture', listModels: () => [], chat: async (messages, definitions) => {
      calls.push({ prompt: JSON.stringify(messages), tools: definitions.map(tool => tool.function.name) })
      return calls.length === 1 ? { content: '', toolCalls: [
        { id: 'skill', name: 'read', arguments: { path: 'v:skills/qq-api', limit: 500 } },
        { id: 'resource', name: 'read', arguments: { path: 'v:skills/bot-sdk/resources/github-app/github-app.ts.txt', offset: 2, limit: 4 } },
        { id: 'injection', name: 'read', arguments: { path: 'v:skills/tool-operations' } },
      ] } : { content: 'done', toolCalls: [] }
    } }
    const store = new Store(join(workspace, 'sessions'))
    const events = new EventService(workspace, bus, async () => { throw new Error('No fanout') })
    const backgroundTasks = new BackgroundTaskManager(bus, events)
    const handoff = new HandoffManager(provider, 128000, { autoHandoff: false }, workspace, store)
    const sessions = new SessionManager({ projectId, workspace, store, bus, provider, tools, agentTypes: agents, context, identity: new IdentityManager(workspace), handoffManager: handoff, events, backgroundTasks,
      conversationPolicies: botConversationPolicies(bots, policy, directory), getLlmRuntimeConfig: () => ({ model: 'fixture', temperature: 0, contextWindow: 128000 }) })
    const agent = new AgentApp({ bus, sessions, agentTypes: agents,
      skills: { load: async () => {}, startWatching: () => {} } as unknown as AgentOptions['skills'],
      mcpManager: { ensureLoaded: async () => {} } as unknown as AgentOptions['mcpManager'],
      commandDispatcher: { dispatch: async () => assert.fail('command') } as unknown as AgentOptions['commandDispatcher'],
      getLlmRuntimeConfig: () => ({ model: 'fixture', temperature: 0, contextWindow: 128000 }) })
    try {
      await agent.start()
      const finished = Promise.withResolvers<void>()
      bus.on('session.turn.finished', fact => { if (fact.inputId === 'probe') finished.resolve() })
      const inputs = channelInputFixture({ projectId, sessions, bots, directory, receive: message => agent.receiveChannelMessage(message) })
      const message = { channelInputGuard: () => {}, channelAddress: { projectId, botInstanceId: bot.id, platform: 'qq', conversationId: 'group:one' }, channel: 'qq', chatId: 'group:one', isGroup: true, admin: false, senderId: 'member', content: 'Read the QQ instructions.', messageId: 'probe', platformMessageId: 'probe', timestamp: new Date().toISOString() } as const
      await sessions.recordPassiveChannel({ version: 1, projectId, connectionId: bot.id, platform: 'qq', conversationId: 'group:one', kind: 'group' }, message, () => {})
      await inputs.receive(message)
      await finished.promise
      assert.equal(calls.length, 2)
      for (const call of calls) assert.deepEqual(call.tools, ['read'])
      assert.match(calls[0]!.prompt, /Read when a QQ Service BOT/)
      assert.match(calls[1]!.prompt, /QQ API for managed Service BOTs/)
      assert.match(calls[1]!.prompt, /github-app.ts.txt/)
      assert.match(calls[1]!.prompt, /totalLines/)
      assert.match(calls[1]!.prompt, /outside the authorized service scope/)
      assert.doesNotMatch(calls[1]!.prompt, /PRIVATE_CONTEXT/)
    } finally {
      await sessions.stop(); await agents.stopWatching(); await handoff.stop(); await backgroundTasks.stop(); await events.stop(); bus.stopAll()
      if (store instanceof SqliteSessionStore) store.close()
    }
  })
})
