import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { Hono } from 'hono'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotInstanceStore } from '../channels/bot-store.ts'
import { ChannelManager } from '../channels/manager.ts'
import { ConfigSchema } from '../config/schema.ts'
import { Bus } from '../bus/bus.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { BotDeployments } from './deployments.ts'
import { DirectoryBots } from './runtime.ts'
import { botFiles } from './sdk-test-fixture.ts'
import { botWorkflowProjection } from './workflow-projection.ts'
import { channelSessionId } from '../bus/events.ts'
import { registerWorkflowRoutes } from '../workflows/management.ts'
import { WorkflowRuntime } from '../workflows/runtime.ts'
import { passiveChannelId } from '../channels/passive-contract.ts'
import { connectionSinkProjection } from '../channels/sink-projection.ts'

const tree = (path: string): unknown => readdirSync(path).sort().map(name => { const p = join(path, name); return [name, statSync(p).isDirectory() ? tree(p) : readFileSync(p, 'utf8')] })
test('real immutable BOT packages project shared connection, distinct groups/Agents, disabled/unsubscribed and invalid deployment without effects or secrets', async () => {
  await withTempWorkspace(async workspace => {
    const store = new BotInstanceStore({ projectId: 'p', path: join(workspace, 'connections.json') })
    const connection = store.create('qq', 'Shared QQ', { enabled: true, appId: 'PRIVATE_APP', secret: 'PRIVATE_SECRET' })
    const bus = new Bus()
    const channels = new ChannelManager(ConfigSchema.parse({}), bus, {} as SessionManager, async () => { throw Error('Must not receive') }, { projectId: 'p', instanceStore: store, factory: () => { throw Error('Must not connect') } })
    const deployments = new BotDeployments({ projectId: 'p', directory: join(workspace, 'deployments'), runGit: async () => { throw Error('No git') } })
    const directory = new DirectoryBots(deployments)
    const binding = (conversationId: string, enabled = true, trigger?: 'mention' | 'all') => ({ platform: 'qq', botInstanceId: connection.id, conversationId, enabled, ...(trigger ? { trigger } : {}), tools: [], parameters: { secret: 'PRIVATE_PARAMETER' }, allowFrom: ['PRIVATE_SENDER'] })
    const deploy = async (id: string, overrides: Record<string, unknown> = {}) => {
      const files = botFiles('throw Error("PRIVATE_MODULE_MUST_NOT_RUN")', overrides)
      files['BOT.md'] = files['BOT.md']!.replace('id: demo', `id: ${id}`).replace('A helpful bot.', 'PRIVATE_PROMPT')
      await deployments.deploy({ id, source: { folderId: 'source', directory: id }, ...deployments.freeze(files) })
    }
    await deploy('sales', { bindings: [binding('group:one', true, 'all')] })
    await deploy('support', { bindings: [binding('group:two'), binding('group:disabled', false), binding('group:unsubscribed')], subscriptions: [ { platform: 'qq', botInstanceId: connection.id, conversationId: 'group:two' }, { platform: 'qq', botInstanceId: connection.id, conversationId: 'group:disabled' } ] })
    await deploy('broken', { invalid: 'PRIVATE_INVALID' })
    const existing = channelSessionId({ projectId: 'p', botInstanceId: connection.id, platform: 'qq', conversationId: 'group:two' })
    const sink = connectionSinkProjection({ projectId: 'p', connectionId: connection.id, platform: 'qq', histories: [], observations: [] })
    const lookedUp: string[] = []
    const options = { projectId: 'p', store, channels, directory, sessionIds: [existing],
      sinkLookup: (id: string) => {
        lookedUp.push(id)
        return connectionSinkProjection({ projectId: 'p', connectionId: id, platform: 'qq', histories: [], observations: [] })
      } }
    const before = tree(workspace)
    const snapshot = botWorkflowProjection(options)
    assert.equal(snapshot.connections.length, 1)
    assert.deepEqual(lookedUp, [connection.id])
    assert.deepEqual(snapshot.sinks, [sink], 'API nests real host-resolved sinks under bots, not copied binding receivers')
    const foreign = botWorkflowProjection({ ...options, sinkLookup: () => ({ ...sink, projectId: 'other' }) })
    assert.deepEqual(foreign.sinks, [])
    assert.ok(foreign.warnings.includes('connection-sink-unavailable'))
    assert.equal(foreign.connections.length, 1, 'A bad projection never hides the transport connection')
    assert.equal(snapshot.bindings.length, 4)
    assert.equal(new Set(snapshot.bindings.map(b => b.connectionId)).size, 1)
    assert.notEqual(snapshot.deployments.find(d => d.id === 'sales')?.agent, snapshot.deployments.find(d => d.id === 'support')?.agent)
    assert.equal(snapshot.deployments.find(d => d.id === 'broken')?.state, 'quarantined')
    assert.equal(snapshot.bindings.find(b => b.topic === 'group:disabled')?.listener, false)
    assert.equal(snapshot.bindings.find(b => b.topic === 'group:unsubscribed')?.subscribed, false)
    assert.equal(snapshot.bindings.find(b => b.topic === 'group:one')?.trigger, 'mention', 'inspection shows the effective group gate')
    assert.equal(directory.inspect('sales')?.bot?.bindings[0]?.trigger, 'all', 'reading a legacy package never rewrites it')
    assert.equal(snapshot.bindings.find(b => b.topic === 'group:two')?.trigger, 'mention')
    assert.deepEqual(snapshot.bindings.find(b => b.topic === 'group:two')?.sessionIds, [existing])
    assert.deepEqual(snapshot.bindings.find(b => b.topic === 'group:one')?.sessionIds, [])
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|prompt|parameters|allowFrom|config|secret/)
    assert.deepEqual(tree(workspace), before)
    assert.deepEqual(directory.diagnostics(), [])
    assert.throws(() => botWorkflowProjection({ ...options, projectId: 'other' }), /Project mismatch/)
    const runtime = new WorkflowRuntime(workspace, 'p', { canUse: () => true, deliver: async () => { throw Error('Must not deliver') } })
    const app = new Hono()
    registerWorkflowRoutes(app, runtime, request => request.headers.get('x-owner') === 'yes', undefined, () => botWorkflowProjection(options))
    assert.equal((await app.request('/api/workflows')).status, 403)
    const response = await app.request('/api/workflows', { headers: { 'x-owner': 'yes' } })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).bots, snapshot)
    assert.equal((await app.request('/api/workflows/control', { method: 'POST', headers: { 'x-owner': 'yes', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'resume', id: 'bot-binding:any' }) })).status, 409)
    store.update(connection.id, { config: { enabled: false } })
    const disabled = botWorkflowProjection(options)
    assert.equal(disabled.connections[0]?.enabled, false)
    assert.equal(disabled.bindings.find(b => b.topic === 'group:one')?.enabled, true, 'Connection disablement does not rewrite package binding enablement')
    assert.equal(disabled.bindings.find(b => b.topic === 'group:one')?.listener, true, 'Listener projection is not transport admission')
    const personalInbox = 'dm:assistant'
    await deploy('personal', { mode: 'personal', agent: 'general', tools: [],  bindings: [{ platform: 'qq', botInstanceId: connection.id, conversationId: personalInbox, tools: [] }] })
    const personalSession = channelSessionId({ projectId: 'p', botInstanceId: connection.id, platform: 'qq', conversationId: personalInbox })
    const personalSource = { version: 1 as const, projectId: 'p', connectionId: connection.id, platform: 'qq' as const, conversationId: personalInbox, kind: 'direct' as const }
    const otherDM = { ...personalSource, conversationId: 'dm:someone-else' }
    const metadata = [personalSource, otherDM].map(channelSource => ({ sessionId: passiveChannelId(channelSource), projectId: 'p', channelSource }))
    const personalView = botWorkflowProjection({ ...options, sessionIds: [personalSession],
      sinkLookup: (id: string) => connectionSinkProjection({ projectId: 'p', connectionId: id, platform: 'qq', histories: metadata, observations: [] }) })
    const ingress = personalView.bindings.find(b => b.deploymentId === 'personal')
    assert.equal(ingress?.kind, 'message')
    assert.deepEqual(ingress?.sessionIds, [personalSession])
    assert.equal(ingress?.topic, personalInbox)
    assert.equal(ingress?.listener, true)
    assert.equal(personalView.deployments.find(d => d.id === 'personal')?.agent, 'general')
    assert.equal(personalView.connections.length, 1, 'Personal and Service can share the same transport')
    assert.doesNotMatch(JSON.stringify(personalView), /PRIVATE_|purpose|host-owner-ingress/)
    const personalSink = personalView.sinks.find(sink => sink.connectionId === connection.id)!
    assert.deepEqual(ingress?.receiverIds, [personalSink.receivers.find(r => r.address.conversationId === personalInbox)!.id])
    const brokenApp = new Hono()
    registerWorkflowRoutes(brokenApp, runtime, () => true, undefined, () => { throw Error('PRIVATE_STORAGE_ERROR') })
    const unavailable = await (await brokenApp.request('/api/workflows')).json()
    assert.equal(unavailable.botsUnavailable, true)
    assert.doesNotMatch(JSON.stringify(unavailable), /PRIVATE_/)
    bus.stopAll()
  })
})
