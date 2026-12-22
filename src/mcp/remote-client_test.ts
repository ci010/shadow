import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { PermissionBroker, setPermissionBroker } from '../permissions/broker.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { setupChildBrowser } from './remote-client.ts'
import type { ChildMcpArgs } from './child-contract.ts'

for (const imported of [false, true]) test(`Child browser requires matching ${imported ? 'migration' : 'profile'} permission and revokes stale adapters`, async t => withTempWorkspace(async home => {
  const broker = new PermissionBroker(join(home, 'policy.json'))
  setPermissionBroker(broker)
  t.after(() => setPermissionBroker(undefined))
  const key = 'a'.repeat(64)
  const profile = { approved: true, mode: 'managed', ...(imported ? { importedSource: key } : { profileKey: key }) }
  const requests: ChildMcpArgs[] = []
  const executor = {
    async *execute({ args }: { args: ChildMcpArgs }) {
      requests.push(args)
      const output = args.action === 'inspect-browser' ? profile : args.action === 'initialize' ? {
        binding: crypto.randomUUID(), tools: [{ name: 'list_pages', description: '', inputSchema: { type: 'object' } }], pages: 'fixture',
      } : { result: 'fixture' }
      yield { type: 'stdout', chunk: JSON.stringify(output) }
      yield { type: 'completed', receipt: { state: 'completed' } }
    },
  }
  const tools = new SessionTools(new Tools(home), home)
  const ctx = { projectId: 'project', sessionId: 'session', remoteWorkdir: { nodeId: 'child', workdirId: 'registered', executor },
    signal: new AbortController().signal, tools } as unknown as ExecutionContext
  const request = broker.request.bind(broker)
  t.mock.method(broker, 'request', async (...args: Parameters<typeof request>) => {
    const result = request(...args)
    const [prompt] = (await broker.snapshot()).pending
    if (prompt) await broker.apply({ action: 'resolve', id: prompt.id, decision: 'once' })
    return result
  })
  const connect = () => setupChildBrowser({ action: 'connect' }, ctx)
  const receipt = JSON.parse(await connect())
  assert.equal(receipt.ready, true)
  assert.deepEqual(requests[1], { action: 'initialize', source: 'chrome-devtools', expectedProfileKey: key })
  const [entry] = (await broker.snapshot()).entries
  assert.equal(entry.deviceId, 'child')
  assert.equal(entry.projectId, imported ? 'project' : undefined)
  assert.equal(entry.capability, imported ? 'browser.profile-migration' : 'browser.managed-profile')
  const [adapter] = tools.activeDynamicTools()
  assert.equal(JSON.parse(await connect()).instance, receipt.instance)
  await broker.apply({ action: 'set', key: entry.key, decision: 'block' })
  assert.deepEqual(requests.at(-1), { action: 'release', binding: receipt.instance })
  assert.deepEqual(tools.activeDynamicTools(), [])
  await assert.rejects(async () => adapter.execute({}, ctx))
  assert.match(await connect(), /^Blocked: Child browser permission/)
  assert.equal(requests.filter(r => r.action === 'initialize').length, 1)
  await tools.resetDynamicAndWait()
}))
