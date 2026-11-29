import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SharedChrome, type SharedChromeRuntime } from './shared-chrome.ts'
import { BrowserMigrationService, type MigrationRuntime } from './migration-service.ts'
import { BrowserMigrationGateway } from './migration-gateway.ts'
import { BrowserMigrationConsent, type BrowserMigrationScope } from './migration-consent.ts'
import { copyUserProfile } from './profile-copy.ts'
import { matchesBootstrapApproval } from '../execution/layerfs/bootstrap.ts'
import { LocalExecutor } from '../execution/local-executor.ts'
import { ProjectExecutor } from '../projects/executor.ts'
import { ProcessManager } from '../execution/processes/manager.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { YieldDecisionRecord, YieldQuestion } from '../sessions/yield-contract.ts'

const secret = 'SYNTHETIC-COOKIE-ONLY-NOT-REAL'
async function nodeFixture(home: string, nodeId: string, failImport = false) {
  const root = join(home, nodeId), source = join(root, 'personal'), executable = join(root, 'browser')
  await mkdir(join(source, 'Default', 'Local Storage'), { recursive: true })
  await writeFile(executable, 'synthetic executable; never launched')
  await writeFile(join(source, 'Default', 'Preferences'), 'synthetic preferences')
  await writeFile(join(source, 'Default', 'Cookies'), 'synthetic nonportable encrypted database')
  await writeFile(join(source, 'Default', 'Local Storage', 'fixture'), 'synthetic local storage')
  await writeFile(join(source, 'Local State'), '{}')
  let copies = 0, imports = 0, launches = 0, exports = 0, failExport = false
  let launchedArgs: string[] = []
  const runtime: SharedChromeRuntime = {
    validateExecutable: async () => {}, validateImportedExecutable: async path => { assert.equal(path, executable) },
    launch(path, args) {
      assert.equal(path, executable); launches++; launchedArgs = args
      let exited = false
      return { get exited() { return exited }, async stop() { exited = true } }
    },
    endpoint: async () => 'ws://127.0.0.1:9444/devtools/browser/synthetic',
  }
  const browser = new SharedChrome(join(root, 'managed'), runtime)
  const migrationRuntime: MigrationRuntime = {
    discover: async () => [{ id: 'brave:stable', browser: 'brave', channel: 'stable', executable, userDataDir: source, profileStatus: 'available', profiles: [{ directory: 'Default', displayName: 'Synthetic' }] }],
    copy: async (...args) => { copies++; return copyUserProfile(...args) },
    endpoint: async () => 'ws://127.0.0.1:9333/devtools/browser/source',
    export: async () => { exports++; if (failExport) throw new Error('denied'); return [{ name: 'fixture', value: secret, domain: '.example.test', path: '/', expires: -1 }] },
    import: async (_endpoint, cookies) => {
      imports++; assert.equal((cookies as any[])[0].value, secret)
      assert.equal(await readFile(join(launchedArgs.find(arg => arg.startsWith('--user-data-dir='))!.slice(16), 'Default', 'Preferences'), 'utf8'), 'synthetic preferences')
      if (failImport) throw new Error('synthetic unconfirmed import')
      return 1
    },
  }
  const service = new BrowserMigrationService(join(root, 'artifacts'), browser, migrationRuntime)
  const executor = new LocalExecutor(new ProcessManager(), nodeId, [{ handles: op => op === 'browser.state', failureOutcome: 'unknown', execute: async (request, signal) => JSON.stringify(await service.call({ nodeId, projectScope: request.projectScope!, sessionId: request.sessionId, workdirId: request.workdirId! }, request.args, signal)) }], () => {})
  const scoped = new ProjectExecutor('fixture-project', executor, () => {})
  return { root, browser, service, executor, scoped, migrationRuntime, source, executable, counts: () => ({ copies, imports, launches, exports }), denyExport: () => { failExport = true } }
}
function recordsFixture() {
  const records: YieldDecisionRecord[] = []
  const context = { projectId: 'fixture-project', sessionId: 'web:fixture', physicalSessionId: 'physical', senderId: 'fixture-human', signal: AbortSignal.timeout(20000), tools: { executionMode: 'session', has: () => true, canUseDynamic: () => true } } as unknown as ExecutionContext
  ;(context.tools as any).dynamicOwner = context.tools
  const verify = async (q: YieldQuestion, reference: any, ctx: ExecutionContext) => matchesBootstrapApproval(q, reference, records, ctx.sessionId)
  const approve = (question: any) => {
    const reference = { sessionId: context.sessionId, physicalId: 'physical', requestId: `approval-${records.length}` }
    records.push({ request: { id: reference.requestId, sessionId: context.sessionId, origin: { physicalId: reference.physicalId }, recipient: { kind: 'user', sessionId: context.sessionId }, createdAt: new Date().toISOString(), deadline: null, question: question.question, options: question.options, defaultOption: question.default_option ?? question.defaultOption }, answer: { requestId: reference.requestId, answeredBy: 'user', answeredAt: new Date().toISOString(), option: question.options[0] } })
    return reference
  }
  return { records, context, verify, approve }
}

for (const [sourceNode, targetNode] of [['main', 'main'], ['main', 'a'], ['b', 'main'], ['b', 'a']]) test(`browser migration ${sourceNode} -> ${targetNode}: real artifact relay, scoped approval and one-time API import`, async () => withTempWorkspace(async home => {
  const nodes = { main: await nodeFixture(home, 'main'), a: await nodeFixture(home, 'a'), b: await nodeFixture(home, 'b') }
  const { context, verify, approve } = recordsFixture()
  context.resolveToolTarget = async workspace => {
    const nodeId = workspace.split('-')[0] as keyof typeof nodes
    const node = nodes[nodeId]
    if (!node) throw new Error('offline')
    return nodeId === 'main' ? { cwd: node.root, fileChangeTarget: { nodeId, workdirId: workspace, folderId: workspace } } : { remoteWorkdir: { nodeId, workdirId: workspace, executor: node.scoped }, fileChangeTarget: { nodeId, workdirId: workspace } }
  }
  if (targetNode !== 'main') context.remoteWorkdir = { nodeId: targetNode, workdirId: `${targetNode}-workspace`, executor: nodes[targetNode as 'a' | 'b'].scoped }
  const gateway = new BrowserMigrationGateway(join(home, 'gateway'), nodes.main.browser, verify, nodes.main.migrationRuntime)
  const args = { action: 'migrate', source_workspace: `${sourceNode}-workspace`, execution_workspace: `${targetNode}-workspace`, source_installation: 'brave:stable', source_profile: 'Default', execution_installation: 'brave:stable' }
  const call = async (extra: object = {}) => JSON.parse(await gateway.execute({ ...args, ...extra }, context))
  try {
    const copyPlan = await call()
    assert.equal(copyPlan.status, 'needs-copy-approval')
    assert.equal(nodes[sourceNode as keyof typeof nodes].counts().copies, 0)
    const approval = approve(copyPlan.approvalRequest)
    const apiPlan = await call({ approval })
    assert.equal(apiPlan.status, 'needs-cdp-approval')
    assert.equal(nodes[targetNode as keyof typeof nodes].counts().launches, 0)
    const cdp_approval = approve(apiPlan.approvalRequest)
    const result = await call({ cdp_approval }) // copy approval reused, no confirm/approval argument
    assert.equal(result.initialized, true); assert.equal(result.ready, false); assert.equal(result.storageReport.accepted, 1)
    assert.equal(JSON.stringify(result).includes(secret), false)
    const target = nodes[targetNode as keyof typeof nodes]
    assert.deepEqual(target.counts().imports, 1)
    const count = nodes[sourceNode as keyof typeof nodes].counts().copies
    const reused = await call()
    assert.equal(reused.reused, true)
    assert.equal(nodes[sourceNode as keyof typeof nodes].counts().copies, count)
    assert.equal(target.counts().imports, 1)
    // Reconstruct gateway/consent store as on Main restart; approvals remain scoped and durable.
    const restarted = new BrowserMigrationGateway(join(home, 'gateway'), nodes.main.browser, verify, nodes.main.migrationRuntime)
    assert.equal(JSON.parse(await restarted.execute(args, context)).reused, true)
    await restarted.shutdown()
    const changed = await call({ source_profile: 'Profile 1' })
    assert.equal(changed.status, 'needs-copy-approval')
    await gateway.execute({ ...args, action: 'revoke-migration' }, context)
    assert.equal((await call()).status, 'needs-copy-approval')
    for (const node of Object.values(nodes)) assert.equal(node.executor.copyJobRetention.payloadJobs, 0)
  } finally { await gateway.shutdown(); for (const node of Object.values(nodes)) { await node.service.reset(); await node.browser.shutdown() } }
}))

test('durable consent rejects unrelated/denied/invalidated records and target changes; local managed reuses persisted scope', async () => withTempWorkspace(async home => {
  const { context, verify, approve, records } = recordsFixture()
  const scope: BrowserMigrationScope = { project: 'fixture-project', sourceNode: 'b', sourceWorkdir: 'source', installation: 'brave:stable', profile: 'Default', targetNode: 'a', targetWorkdir: 'target', targetInstallation: 'brave:stable', cdpEndpoint: 'source-profile' }
  const file = join(home, 'consent.json'), consent = new BrowserMigrationConsent(file, verify)
  const reference = approve(await consent.question(scope, false))
  records[0]!.answer!.option = 'Do not allow.'
  await assert.rejects(consent.authorize(scope, false, reference, context), /does not match/)
  records[0]!.answer!.option = records[0]!.request.options[0]!
  assert.equal(await consent.authorize(scope, false, reference, context), true)
  const fresh = new BrowserMigrationConsent(file, async () => { throw new Error('should not ask again') })
  assert.equal(await fresh.authorize(scope, false, undefined, context), true)
  for (const changed of [{ profile: 'Profile 1' }, { sourceNode: 'c' }, { targetNode: 'd' }, { project: 'different' }, { targetInstallation: 'chrome:stable' }, { cdpEndpoint: 'ws://127.0.0.1:9555/devtools/browser/other' }]) assert.equal(await fresh.allowed({ ...scope, ...changed }, false), false)
  assert.equal(await fresh.allowed(scope, true), false)
  await fresh.revoke(scope)
  // Even a once-valid receipt cannot re-grant after explicit revocation.
  await assert.rejects(consent.authorize(scope, false, reference, context), /does not match/)
  records[0]!.invalidated = { reason: 'fixture', at: new Date().toISOString() } as any
  await assert.rejects(consent.authorize(scope, false, reference, context), /does not match/)
  const node = await nodeFixture(home, 'local-managed')
  const gateway = new BrowserMigrationGateway(join(home, 'gateway'), node.browser, verify, node.migrationRuntime)
  const choice = { browser: 'brave' as const, executablePath: node.executable, userDataDir: node.source, profileDirectory: 'Default' }
  try {
    const plan = JSON.parse((await gateway.authorizeManaged(choice, undefined, context))!)
    const localApproval = approve(plan.approvalRequest)
    assert.equal(await gateway.authorizeManaged(choice, localApproval, context), undefined)
    const restart = new BrowserMigrationGateway(join(home, 'gateway'), node.browser, verify, node.migrationRuntime)
    assert.equal(await restart.authorizeManaged(choice, undefined, context), undefined)
    assert.equal(JSON.parse((await restart.authorizeManaged({ ...choice, profileDirectory: 'Profile 1' }, undefined, context))!).status, 'needs-copy-approval')
    await restart.authorizeManaged(choice, undefined, context, true)
    assert.equal(JSON.parse((await gateway.authorizeManaged(choice, undefined, context))!).status, 'needs-copy-approval')
    await restart.shutdown()
  } finally { await gateway.shutdown(); await node.service.reset(); await node.browser.shutdown() }
}))

test('artifact owner isolation, strict inputs and cleanup; API initialization failure is never replayed', async () => withTempWorkspace(async home => {
  const source = await nodeFixture(home, 'source'), target = await nodeFixture(home, 'target', true)
  const owner = { nodeId: 'source', projectScope: 'fixture-project', workdirId: 'registered', sessionId: 'session' }, signal = AbortSignal.timeout(10000)
  try {
    await assert.rejects(source.service.call(owner, { action: 'prepare', source: { installation: 'brave:stable', profile: '../../outside' }, path: '/arbitrary' }, signal))
    const prepared: any = await source.service.call(owner, { action: 'prepare', source: { installation: 'brave:stable', profile: 'Default' }, cdp: { approved: true } }, signal)
    for (const change of [{ nodeId: 'other' }, { projectScope: 'other' }, { workdirId: 'other' }, { sessionId: 'other' }]) await assert.rejects(source.service.call({ ...owner, ...change }, { action: 'read', artifact: prepared.artifact, path: 'cookies.json', offset: 0 }, signal), /foreign owner/)
    await assert.rejects(source.service.call(owner, { action: 'read', artifact: prepared.artifact, path: '../outside', offset: 0 }, signal))
    await source.service.call(owner, { action: 'release', artifact: prepared.artifact }, signal)
    assert.deepEqual(await readdir(join(source.root, 'artifacts')), [])
    const report = { status: 'ready' as const, copiedFiles: 0, absent: [], warnings: [], loginData: 'unverified' as const, message: 'synthetic' }
    const directory = join(target.root, 'imported'); await mkdir(directory)
    let attempts = 0
    const choice = { browser: 'brave' as const, executablePath: target.executable, userDataDir: target.source, profileDirectory: 'Default' }
    await target.browser.adoptImported(choice, 'a'.repeat(64), directory, report, async () => { attempts++; throw new Error('uncertain API') }, signal)
    await assert.rejects(target.browser.ensure(choice, signal), /uncertain API/)
    await assert.rejects(target.browser.ensure(choice, signal), /refusing automatic replay/)
    assert.equal(attempts, 1)
  } finally { await source.service.reset(); await target.service.reset(); await source.browser.shutdown(); await target.browser.shutdown() }
}))


test('approved but unavailable source CDP stays needs-cdp-approval; file-only initialization is explicit and never silently upgraded', async () => withTempWorkspace(async home => {
  const node = await nodeFixture(home, 'main'), { context, verify, approve } = recordsFixture()
  context.resolveToolTarget = async workspace => ({ cwd: node.root, fileChangeTarget: { nodeId: 'main', workdirId: workspace, folderId: workspace } })
  const gateway = new BrowserMigrationGateway(join(home, 'gateway'), node.browser, verify, node.migrationRuntime)
  const args = { action: 'migrate', source_workspace: 'main-workspace', execution_workspace: 'main-workspace', source_installation: 'brave:stable', source_profile: 'Default', execution_installation: 'brave:stable' }
  const call = async (extra: object = {}) => JSON.parse(await gateway.execute({ ...args, ...extra }, context))
  try {
    const plan = await call(), approval = approve(plan.approvalRequest)
    const apiPlan = await call({ approval }), cdp_approval = approve(apiPlan.approvalRequest)
    node.denyExport()
    const unavailable = await call({ cdp_approval })
    assert.equal(unavailable.status, 'needs-cdp-approval'); assert.equal(unavailable.ready, false)
    assert.equal(unavailable.approvalRequest, undefined) // already granted; browser itself has not allowed a connection
    assert.equal(node.counts().launches, 0)
    const partial = await call({ allow_partial: true })
    assert.equal(partial.status, 'partial'); assert.equal(partial.storageReport.cookies, 'needs-cdp-approval')
    assert.equal(partial.copyReport.loginData, 'unverified') // file presence does NOT imply portable login
    assert.equal(node.counts().imports, 0); assert.equal(node.counts().launches, 1)
    const before = node.counts()
    assert.equal((await call()).reused, true)
    assert.deepEqual(node.counts(), before)
  } finally { await gateway.shutdown(); await node.service.reset(); await node.browser.shutdown() }
}))
