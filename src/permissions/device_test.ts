import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PermissionBroker, setPermissionBroker } from './broker.ts'
import { desktopResource } from './device.ts'
import { DesktopConnection, DesktopDeviceGate } from '../desktop-mcp/service.ts'
import { McpConnection } from '../mcp/client.ts'
import { ChildMcpTool } from '../mcp/remote-client.ts'
import { BrowserMigrationGateway } from '../browser/migration-gateway.ts'
import { BrowserMigrationService } from '../browser/migration-service.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { Tools, SessionTools } from '../tools/registry.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'shadow-device-policy-'))
  const broker = new PermissionBroker(join(root, 'policy.json'))
  setPermissionBroker(broker)
  t.after(async () => { setPermissionBroker(undefined); await rm(root, { recursive: true, force: true }) })
  const base = new Tools(root)
  base.register({ name: 'invoke_tool', parameters: { type: 'object', properties: {} }, description: 'inert', execute: async () => '' })
  const tools = new SessionTools(base, root)
  tools.setExecutionScope('session', [])
  const context = { projectId: 'p', sessionId: 's', tools, channel: 'web', signal: AbortSignal.timeout(5000) } as ExecutionContext
  const resolve = async (capability: string, device: string, decision: 'allow' | 'once' | 'dismiss') => {
    await new Promise<void>(resolve => setImmediate(resolve))
    const [prompt] = (await broker.snapshot()).pending
    assert.equal(prompt?.capability, capability)
    assert.equal(prompt.deviceId, device)
    assert.match(prompt.resourceId, /^[a-f0-9]{64}$/)
    await broker.apply({ action: 'resolve', id: prompt.id, decision })
    return prompt
  }
  return { root, broker, context, resolve }
}

test('Main connected desktop checks both permissions on each dispatch and revoke aborts queued work', async t => {
  const { context, broker, resolve } = await fixture(t)
  const gate = new DesktopDeviceGate()
  const connection = new DesktopConnection({ name: 'agent-desktop', transport: 'stdio' }, gate, () => {})
  const dispatch = t.mock.method(McpConnection.prototype, 'callTool', async () => 'fixture')
  await assert.rejects(connection.callTool('desktop_snapshot', {}), /owning session/)
  const read = () => connection.callToolInContext('desktop_clipboard', { action: 'read' }, context)
  const denied = assert.rejects(read(), /Clipboard read permission denied/)
  assert.equal((await resolve('desktop.control', 'main', 'allow')).projectId, undefined)
  await resolve('clipboard.read', 'main', 'dismiss')
  await denied
  assert.equal(dispatch.mock.callCount(), 0)
  const once = read()
  await resolve('clipboard.read', 'main', 'once')
  assert.equal(await once, 'fixture')
  const held = Promise.withResolvers<void>()
  const first = gate.run(context.signal, () => held.promise)
  const queued = assert.rejects(read(), { name: 'AbortError' })
  await resolve('clipboard.read', 'main', 'allow')
  await broker.revoke(desktopResource('main', 'desktop.control'))
  held.resolve()
  await Promise.all([first, queued])
  assert.equal(dispatch.mock.callCount(), 1)
})

test('Child adapter denies clipboard even with desktop approved; owner rechecked after prompt', async t => {
  const { context, resolve } = await fixture(t)
  let jobs = 0, authorized = true
  context.remoteWorkdir = { nodeId: 'child', workdirId: 'w', executor: { execute() { jobs++; throw new Error('unexpected dispatch') } } } as never
  const child = new ChildMcpTool('agent-desktop', context, crypto.randomUUID(), { name: 'clipboard_read', description: '', inputSchema: {} }, () => {
    if (!authorized) throw new Error('owner revoked')
  })
  const denied = assert.rejects(child.execute({}, context), /Clipboard read permission denied/)
  await resolve('desktop.control', 'child', 'allow')
  await resolve('clipboard.read', 'child', 'dismiss')
  await denied
  const revoked = assert.rejects(child.execute({}, context), /owner revoked/)
  authorized = false
  await resolve('clipboard.read', 'child', 'allow')
  await revoked
  assert.equal(jobs, 0)
})

test('Migration ignores legacy consent and caller approval; copy and CDP independently scoped to project and both endpoints', async t => {
  const { root, context, resolve, broker } = await fixture(t)
  await writeFile(join(root, 'consent.json'), 'invalid legacy state')
  const gateway = new BrowserMigrationGateway(root, {} as never, undefined, 'p')
  let sourceNode = 'child'
  context.resolveToolTarget = async workspace => workspace === 'from'
    ? { remoteWorkdir: { nodeId: sourceNode, workdirId: 'work' } as never, fileChangeTarget: { nodeId: sourceNode, workdirId: 'work' } }
    : { cwd: root, fileChangeTarget: { nodeId: 'main', workdirId: 'target' } }
  const local = t.mock.method(BrowserMigrationService.prototype, 'call', async () => ({ selected: false }))
  const input = { action: 'migrate', source_workspace: 'from', execution_workspace: 'to', source_installation: 'private-source', execution_installation: 'private-target', source_profile: 'Default', approval: true, cdp_approval: true }
  const pending = gateway.execute(input, context)
  const copy = await resolve('browser.profile-migration', 'main', 'allow')
  assert.equal(copy.projectId, 'p')
  assert.match(copy.label, /child → main/)
  assert.doesNotMatch(JSON.stringify(copy), /private-|Default/)
  const cdp = await resolve('browser.cdp-export', 'main', 'dismiss')
  assert.equal(cdp.resourceId, copy.resourceId)
  assert.equal(JSON.parse(await pending).status, 'needs-cdp-approval')
  assert.equal(local.mock.callCount(), 1)
  await gateway.execute({ ...input, action: 'revoke-migration' }, context)
  assert.equal(await broker.decision(copy), 'ask')
  sourceNode = 'other'
  const changed = gateway.execute(input, context)
  assert.notEqual((await resolve('browser.profile-migration', 'main', 'dismiss')).resourceId, copy.resourceId)
  assert.equal(JSON.parse(await changed).status, 'needs-copy-approval')
  assert.equal(local.mock.callCount(), 1)
})
