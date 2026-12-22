import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as VueRouter from 'vue-router'
import ts from 'typescript'
import { hostBase, projectBase } from './api-url.ts'
import { liveProjectId } from './composables/useLiveClient.ts'
import { agentDefinitionId } from './knowledge-definitions.ts'
import { microAppNavigation } from './microapp-navigation.ts'

function applicationRouter(protocol: 'http:' | 'file:'): VueRouter.Router {
  const source = readFileSync(new URL('./router.ts', import.meta.url), 'utf8').replace('import.meta.env.MODE', JSON.stringify('web'))
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const module = { exports: {} as { default: VueRouter.Router } }
  new Function('require', 'module', 'exports', 'location', outputText)(
    (id: string) => {
      if (id.endsWith('.vue')) return {}
      if (id === './team.ts') return { teamMode: false }
      if (id === './knowledge-definitions.ts') return { agentDefinitionId }
      if (id === './microapp-navigation.ts') return { microAppNavigation }
      assert.equal(id, 'vue-router')
      return {
        ...VueRouter,
        createWebHistory: VueRouter.createMemoryHistory,
        createWebHashHistory: VueRouter.createMemoryHistory,
      }
    },
    module, module.exports, { protocol },
  )
  return module.exports.default
}

for (const protocol of ['http:', 'file:'] as const) {
  test(`${protocol} nodes live under settings and legacy links redirect`, async () => {
    const router = applicationRouter(protocol)
    for (const location of ['/settings/nodes', '/nodes', '/workspaces', '/approvals', { name: 'nodes' }]) {
      await router.push(location)
      assert.equal(router.currentRoute.value.name, 'settings')
      assert.equal(router.currentRoute.value.params.section, 'nodes')
      assert.equal(router.currentRoute.value.path, '/settings/nodes')
    }
  })
  test(`${protocol} project routes retain project, session, automation, child pane and hash`, async () => {
    const router = applicationRouter(protocol)
    for (const path of [
      '/projects',
      '/projects/owner%20one/board',
      '/projects/owner%20one/workflows?workflow=external%3Aissues&run=run-not-session',
      '/projects/owner%20one/chat/web%3Achat-same?automation=daily&child=task%3Aone#message-2',
      '/projects/other/chat/web%3Achat-same',
      '/projects/owner%20one/settings/bots',
      '/projects/owner%20one/settings/connections',
      '/projects/owner%20one/chat/web%3Achat-same?panel=knowledge&entry=memory%2Ftopics%2Fexample.md',
      '/projects/owner%20one/logs',
      '/projects/owner%20one/spans',
    ]) {
      const expected = router.resolve(path)
      await router.push(path)
      assert.equal(router.currentRoute.value.path, expected.path)
      assert.deepEqual(router.currentRoute.value.params, expected.params)
      assert.deepEqual(router.currentRoute.value.query, expected.query)
      assert.equal(router.currentRoute.value.hash, expected.hash)
      assert.equal(router.currentRoute.value.redirectedFrom, undefined)
    }
  })
  test(`${protocol} the legacy Dashboard URL redirects to Board with Work and hash intact`, async () => {
    const router = applicationRouter(protocol)
    await router.push('/projects/owner%20one/dashboard?work=work%3A6421bbfb-de99-58b8-b296-68517d3e4d2d#details')
    const current = router.currentRoute.value
    assert.equal(current.name, 'project-board')
    assert.equal(current.params.projectId, 'owner one')
    assert.equal(current.query.work, 'work:6421bbfb-de99-58b8-b296-68517d3e4d2d')
    assert.equal(current.hash, '#details')
  })
  test(`${protocol} legacy Agents navigation retains project, agent, channel and hash`, async () => {
    const router = applicationRouter(protocol)
    for (const [path, projectId, agent] of [
      ['/projects/owner%20one/agents/reviewer?channel=web&retained=yes#tools', 'owner one', 'reviewer'],
      ['/projects/owner%20one/settings/agents?agent=reviewer&channel=web&retained=yes#tools', 'owner one', 'reviewer'],
      ['/agents/plan?channel=web&retained=yes#tools', 'default', 'plan'],
      ['/projects/owner%20one/agents?agent=explore&channel=web&retained=yes#tools', 'owner one', 'explore'],
    ]) {
      await router.push(path!)
      assert.equal(router.currentRoute.value.name, 'chat')
      assert.equal(router.currentRoute.value.params.projectId, projectId)
      assert.deepEqual(router.currentRoute.value.query, { entry: agentDefinitionId(agent!), panel: 'knowledge', channel: 'web', retained: 'yes' })
      assert.equal(router.currentRoute.value.hash, '#tools')
    }
    await router.push({ name: 'agents', params: { projectId: 'a', agentName: 'plan' }, query: { channel: 'wechat' } })
    assert.equal(router.currentRoute.value.name, 'chat')
    assert.deepEqual(router.currentRoute.value.query, { entry: agentDefinitionId('plan'), panel: 'knowledge', channel: 'wechat' })
    await router.push('/projects/a/settings/agents')
    assert.equal(router.currentRoute.value.query.panel, 'knowledge')
    assert.equal(router.currentRoute.value.query.entry, undefined)
  })
  test(`${protocol} old Knowledge links open the conversation document tab`, async () => {
    const router = applicationRouter(protocol)
    await router.push('/projects/owner%20one/knowledge?entry=memory%2Ftopics%2Fexample.md#graph')
    assert.equal(router.currentRoute.value.name, 'chat')
    assert.equal(router.currentRoute.value.params.projectId, 'owner one')
    assert.deepEqual(router.currentRoute.value.query, { panel: 'knowledge', entry: 'memory/topics/example.md' })
    assert.equal(router.currentRoute.value.hash, '#graph')
    await router.push('/knowledge?entry=builtin%3Askills%2Fnode')
    assert.equal(router.currentRoute.value.name, 'chat')
    assert.equal(router.currentRoute.value.params.projectId, 'default')
    assert.deepEqual(router.currentRoute.value.query, { panel: 'knowledge', entry: 'builtin:skills/node' })
  })
}

test('root and default chat entry points still reach the default project', async () => {
  const router = applicationRouter('http:')
  await router.push('/')
  assert.equal(router.currentRoute.value.name, 'chat')
  assert.equal(router.currentRoute.value.params.projectId, 'default')
  await router.push('/chat/web%3Achat-same?automation=daily&child=task%3Aone#message-2')
  assert.equal(router.currentRoute.value.name, 'chat')
  assert.deepEqual(router.currentRoute.value.params, { projectId: 'default', sessionId: 'web:chat-same' })
  assert.deepEqual(router.currentRoute.value.query, { automation: 'daily', child: 'task:one' })
  assert.equal(router.currentRoute.value.hash, '#message-2')
})

test('unsupported scope routes do not resolve to a project', () => {
  const router = applicationRouter('http:')
  for (const path of ['/unsupported', '/unsupported/owner/chat/web%3Achat-same']) {
    assert.equal(router.resolve(path).matched.length, 0)
  }
})

test('host and live topic resolution recognize only canonical project scopes', () => {
  const base = 'https://fixture.invalid/prefix/projects/owner%20one/'
  assert.equal(hostBase(base), 'https://fixture.invalid/prefix')
  assert.equal(liveProjectId(base), 'owner one')
  assert.equal(projectBase('https://fixture.invalid/prefix', 'owner one'), base)
  assert.equal(liveProjectId('https://fixture.invalid'), 'default')
  const unsupported = 'https://fixture.invalid/prefix/unsupported/owner%20one'
  assert.equal(hostBase(unsupported), unsupported, 'An unsupported suffix is not stripped as a Project scope')
  assert.equal(liveProjectId(unsupported), 'default', 'An unsupported suffix never supplies a Project owner')
})

test('dev collector observes initial default redirect but never invents Project for unscoped pages', async () => {
  const { watchFrontendLogScope } = await import('./frontend-log-scope.ts')
  const router = applicationRouter('http:')
  const starts: string[] = []
  const signals: AbortSignal[] = []
  const stop = watchFrontendLogScope(() => {
    const id = router.currentRoute.value.params.projectId
    return typeof id === 'string' ? projectBase('http://fixture.test', id) : undefined
  }, (base, signal) => { starts.push(base); signals.push(signal); return () => {} })
  assert.deepEqual(starts, [])
  await router.push('/')
  assert.deepEqual(starts, ['http://fixture.test/projects/default/'])
  await router.push('/projects/other/chat')
  assert.equal(signals[0]!.aborted, true)
  assert.equal(starts.at(-1), 'http://fixture.test/projects/other/')
  await router.push('/projects')
  assert.equal(signals.at(-1)!.aborted, true)
  assert.equal(starts.length, 2)
  stop()
})
