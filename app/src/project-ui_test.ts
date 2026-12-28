import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createRenderer, defineComponent, h, nextTick, reactive, ref, type Component, type ComponentPublicInstance } from 'vue'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { useModelSelection, type ModelSelection } from './model-selection.ts'
import * as modelSelectionModule from './model-selection.ts'
import type { BotInstanceStatus } from './bot-settings.ts'
import * as projectsModule from './projects.ts'
import { parseSessionGraph } from './folders-sidebar.ts'
import { createProjectLiveState } from './project-live-state.ts'
import type { LiveClient } from './live-client.ts'

function mountScript(t: TestContext, filename: string, props: Record<string, unknown>, probe?: Component, mocks: Record<string, unknown> = {}) {
  const url = new URL(`./components/${filename}`, import.meta.url)
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const source = compileScript(descriptor, { id: filename }).content
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const module = { exports: {} as { default: Component & { render?: () => ReturnType<typeof h> | null } } }
  const require = createRequire(url)
  const liveMock = mocks['../composables/useLiveClient.ts'] as { useLiveClientPool?: () => { client: (base: string) => Pick<LiveClient, 'subscribe'> } } | undefined
  const projectMock = mocks['../projects.ts'] as typeof projectsModule | undefined
  const liveState = createProjectLiveState(liveMock?.useLiveClientPool?.() ?? {
    client: () => ({ subscribe: () => ({ ready: async () => {}, close() {} }) }),
  }, {
    delayMs: 0,
    request: async (input, init) => {
      if (new URL(String(input)).pathname === '/api/projects' && projectMock) {
        return Response.json({ projects: await projectMock.createProjectsClient('http://fixture').list() })
      }
      return fetch(input, init)
    },
  })
  t.after(() => liveState.dispose())
  new Function('require', 'module', 'exports', 'window', outputText)(
    (id: string) => mocks[id] ?? (id === '../composables/useProjectLiveState.ts' ? { useProjectLiveState: () => liveState }
      : id.endsWith('.vue') ? {} : id === '../model-selection.ts' ? modelSelectionModule : require(id)),
    module, module.exports, new EventTarget(),
  )
  module.exports.default.render = () => probe ? h(probe) : null
  const renderer = createRenderer<object, object>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {},
    setText() {}, setElementText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null,
  })
  let instance: ComponentPublicInstance | null = null
  const app = renderer.createApp(defineComponent({
    setup: () => () => h(module.exports.default, { ...props, ref: (value: ComponentPublicInstance | null) => { instance = value } }),
  }))
  app.use(createResourceStores())
  app.mount({})
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  t.after(unmount)
  return Object.assign(() => {
    assert.ok(instance)
    return Reflect.get(instance.$, 'setupState')
  }, { unmount })
}
const settle = () => new Promise(resolve => setTimeout(resolve, 10))
const config = (model: string) => ({ agent: { model, workspace: 'C:\\synthetic', temperature: .7 }, learning: {} })

test('ProjectConversation accepts recovered defaults after a failed load without a third GET', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = async (ms = 0) => { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)) }
  let reads = 0
  t.mock.method(globalThis, 'fetch', async () => ++reads === 1
    ? Response.json({ message: 'Not ready' }, { status: 503 }) : Response.json(config('restored')))
  const observers: import('./live-client.ts').LiveObserver[] = []
  const pool = { client: () => ({ subscribe(_topic: unknown, observer: import('./live-client.ts').LiveObserver) {
    observers.push(observer); return { ready: async () => {}, close() {} }
  } }) }
  const state = mountScript(t, 'ProjectConversation.vue', {
    apiBase: 'http://restore-fixture/projects/a/', projectId: 'a', projectName: 'A', sessionId: '', visible: true, selectedOwner: true,
  }, undefined, { '../composables/useLiveClient.ts': { useLiveClientPool: () => pool } })
  await tick()
  assert.match(state().error, /503/)
  for (const observer of observers) observer.reset('project-removed')
  assert.ok(state().error)
  for (const observer of observers) observer.reset('project-restored')
  await tick(50); await tick()
  assert.equal(state().current, 'restored')
  assert.equal(state().error, '')
  assert.equal(await state().prepareFirstMessage(new AbortController().signal), true)
  assert.equal(reads, 2)
})

test('project deletion confirmation matches the captured name, prevents duplicates and retains failures for retry', async t => {
  const requests: Array<{ init?: RequestInit; finish: (value: unknown, status?: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ init, finish: (value, status = 200) => resolve(Response.json(value, { status })) })
  }))
  const deleted: string[] = []
  const state = mountScript(t, 'ProjectDeleteDialog.vue', {
    apiBase: 'http://fixture', project: { id: 'a', name: 'Alpha', createdAt: '' }, onDeleted: (id: string) => deleted.push(id),
  }, undefined, { vue: { ...Vue, onMounted() {} } })
  state().confirmation = 'alpha'
  await state().submit()
  assert.equal(requests.length, 0)
  state().confirmation = 'Alpha'
  const pending = state().submit()
  await state().submit()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].init?.method, 'DELETE')
  requests[0].finish({ message: 'Stop active project work first.' }, 409)
  await pending
  assert.deepEqual(deleted, [])
  assert.equal(state().confirmation, 'Alpha')
  assert.match(state().error, /Stop active/)
  const retry = state().submit()
  await nextTick()
  requests[1].finish({ deletedProjectId: 'a' })
  await retry
  assert.deepEqual(deleted, ['a'])
})

test('file explorer preserves automatic conversation sizing while Dashboard can explicitly start collapsed', t => {
  const mocks = {
    vue: { ...Vue, onMounted() {}, onUnmounted() {} },
    'vue-router': { useRoute: () => reactive({ name: 'chat', params: {}, query: {} }), useRouter: () => ({}) },
    '../../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ uiScopes: [] }) },
    '../../composables/useMobileChrome.ts': { useMobileHeader: () => ({ visible: ref(false) }) },
    '../../composables/useWorkdirGit.ts': {
      useWorkdirGit: () => ({ status: ref(), loading: ref(false), error: ref(''), offline: ref(false), revision: ref(0), refresh() {} }),
    },
  }
  const props = { apiBase: 'http://fixture', sessionId: 'web:one', contextKey: 'conversation', active: true }
  const conversation = mountScript(t, 'files/FileWorkbench.vue', props, undefined, mocks)
  assert.equal(conversation().preference, undefined)
  conversation().width = 1000
  assert.equal(conversation().expanded, true, 'Wide conversations keep the existing open explorer default')
  conversation().width = 700
  assert.equal(conversation().expanded, false)
  const dashboard = mountScript(t, 'files/FileWorkbench.vue', { ...props, initialExplorerOpen: false }, undefined, mocks)
  dashboard().width = 1000
  assert.equal(dashboard().expanded, false, 'Dashboard alone opts out of automatic explorer expansion')
})

test('App web search form retains failed edits, clears saved secrets and prevents duplicate saves', async t => {
  const requests: Array<{ url: string; init?: RequestInit; finish: (value: unknown, status?: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: unknown, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ url: String(url), init, finish: (value, status = 200) => resolve(Response.json(value, { status })) })
  }))
  const state = mountScript(t, 'WebSearchSettings.vue', { apiBase: 'http://fixture' })
  const initial = {
    provider: 'auto', effectiveProvider: 'firecrawl', ready: true,
    keys: { firecrawl: true, brave: false, exa: false, tavily: false },
  }
  requests[0].finish(initial)
  await settle()
  assert.equal(state().dirty, false)
  state().provider = 'exa'
  state().keys.exa.value = 'synthetic-new-key'
  state().keys.firecrawl.remove = true
  const failed = state().save()
  await state().save()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].url, 'http://fixture/api/app/web-search')
  assert.deepEqual(JSON.parse(String(requests[1].init?.body)), {
    provider: 'exa', apiKeys: { firecrawl: null, exa: 'synthetic-new-key' },
  })
  requests[1].finish({ error: 'synthetic-private-error' }, 500)
  await failed
  assert.equal(state().keys.exa.value, 'synthetic-new-key')
  assert.equal(state().keys.firecrawl.remove, true)
  assert.match(state().error, /Reload/)
  assert.doesNotMatch(state().error, /synthetic-private/)
  const saved = state().save()
  requests[2].finish({
    provider: 'exa', effectiveProvider: 'exa', ready: true,
    keys: { firecrawl: false, brave: false, exa: true, tavily: false },
  })
  await saved
  assert.equal(state().keys.exa.value, '')
  assert.equal(state().keys.firecrawl.remove, false)
  assert.equal(state().dirty, false)
  assert.match(state().notice, /all Projects/)
})

test('App web search form discards stale responses when Main changes', async t => {
  const requests: Array<{ init?: RequestInit; finish: (value: unknown) => void }> = []
  t.mock.method(globalThis, 'fetch', (_url: unknown, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ init, finish: value => resolve(Response.json(value)) })
  }))
  const props = reactive({ apiBase: 'http://first' })
  const state = mountScript(t, 'WebSearchSettings.vue', props)
  props.apiBase = 'http://second'
  await nextTick()
  assert.equal(requests[0].init?.signal?.aborted, true)
  requests[1].finish({
    provider: 'tavily', effectiveProvider: 'tavily', ready: true,
    keys: { firecrawl: false, brave: false, exa: false, tavily: true },
  })
  await settle()
  requests[0].finish({
    provider: 'auto', effectiveProvider: 'firecrawl', ready: true,
    keys: { firecrawl: false, brave: false, exa: false, tavily: false },
  })
  await settle()
  assert.equal(state().provider, 'tavily')
})

test('session heading rename trims and saves, retains failed edits, and cancels stale requests', async t => {
  const requests: Array<{ url: string; init?: RequestInit; finish: (value: unknown, status?: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: unknown, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ url: String(url), init, finish: (value, status = 200) => resolve(Response.json(value, { status })) })
  }))
  const renamed: string[] = []
  const props = reactive({
    apiBase: 'http://fixture/projects/a', sessionId: 'web:one', projectName: 'Alpha',
    name: 'Old', physicalId: null, revision: 0, active: true, canRename: true,
    onRenamed: (name: string) => renamed.push(name),
  })
  const state = mountScript(t, 'SessionHeading.vue', props)
  const details = { sessionId: 'web:one', name: 'Old',
    workdir: { kind: 'local', displayPath: 'C:\\synthetic' }, usage: null, usageScope: 'session',
    context: { usedTokens: null, windowTokens: null } }
  requests[0].finish(details)
  await settle()
  await state().startRename()
  assert.equal(state().draftName, 'Old', 'Project prefix is not part of the editable name')
  state().draftName = '  New name  '
  const save = state().saveName()
  await state().saveName()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].url, 'http://fixture/projects/a/api/sessions/web%3Aone/name')
  assert.deepEqual(JSON.parse(requests[1].init!.body as string), { name: 'New name' })
  state().cancelRename()
  assert.equal(state().editing, true, 'Do not imply cancellation after dispatch')
  requests[1].finish({}, 500)
  await save
  assert.equal(state().draftName, '  New name  ')
  assert.equal(state().editing, true)
  assert.match(state().renameError, /Retry/)
  assert.deepEqual(renamed, [])
  const retry = state().saveName()
  requests[2].finish({ sessionId: 'web:one', name: 'New name' })
  await retry
  assert.equal(state().name, 'Alpha / New name')
  assert.equal(state().editing, false)
  assert.deepEqual(renamed, ['New name'])
  await state().startRename()
  state().draftName = 'Another'
  const late = state().saveName()
  assert.equal(requests[3].init?.signal?.aborted, true, 'Old details cannot overwrite the rename')
  props.sessionId = 'web:two'
  props.name = 'Second'
  await nextTick()
  assert.equal(requests[4].init?.signal?.aborted, true)
  requests[4].finish({ sessionId: 'web:one', name: 'Another' })
  requests[3].finish(details)
  await late
  assert.deepEqual(renamed, ['New name'])
  assert.equal(state().editing, false)
  assert.equal(state().name, 'Alpha / Second')
})

test('session rename validates input, cancels without requests and respects read-only UI', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    sessionId: 'web:one', name: 'Original', workdir: { kind: 'local', displayPath: null },
    usage: null, usageScope: 'session', context: { usedTokens: null, windowTokens: null },
  }))
  const props = reactive({ apiBase: 'http://fixture', sessionId: 'web:one', name: 'Original',
    physicalId: null, revision: 0, active: true, canRename: false })
  const state = mountScript(t, 'SessionHeading.vue', props)
  await settle()
  await state().startRename()
  assert.equal(state().editing, false)
  props.canRename = true
  await nextTick()
  await state().startRename()
  for (const invalid of ['', '  ', 'a'.repeat(121), 'bad\nname']) {
    state().draftName = invalid
    await state().saveName()
    assert.ok(state().renameError)
  }
  state().cancelRename()
  assert.equal(state().editing, false)
  assert.equal(state().name, 'Original')
})

test('canonical topics take precedence over legacy names and admin fallback labels', () => {
  const sessions = parseSessionGraph({ sessions: [
    { sessionId: 'web:topic', name: 'My name', title: 'Generated', topic: 'Topic title' },
    { sessionId: 'web:chat-admin', name: 'My admin' },
  ], nodes: [] })
  assert.deepEqual(sessions.map(session => session.label), ['Topic title', 'My admin'])
  assert.equal(sessions[0].topic, 'Topic title')
})

test('Project session invalidation also refreshes its folder catalog for agent-registered folders', async t => {
  let invalidate: (() => void) | undefined
  t.mock.method(globalThis, 'fetch', async (url: URL) => Response.json(url.pathname.endsWith('/summary')
    ? { sessions: [], nodes: [] } : { activity: {} }))
  const state = mountScript(t, 'ProjectGroup.vue', {
    apiBase: 'http://fixture', project: { id: 'a', name: 'A', createdAt: '' },
    navigationKey: '/projects/a/chat/web:chat-admin', selectedProjectId: 'a',
    selectedSessionId: 'web:chat-admin', remoteFolders: true,
  }, undefined, {
    '../composables/useLiveClient.ts': {
      useLiveClientPool: () => ({ client: () => ({ subscribe: (topic: { projectId: string }, observer: { reset: () => void }) => {
        assert.equal(topic.projectId, 'a')
        invalidate = observer.reset
        return { close() {} }
      } }) }),
    },
  })
  await settle()
  assert.equal(state().liveFolderRevision, 0)
  assert.ok(invalidate)
  invalidate()
  invalidate()
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(state().liveFolderRevision, 1, 'Coalesced session events invalidate the owning folder catalog once')
})

test('bot sidebar names stay Project-scoped and late catalogs cannot replace another Project while activity remains live', async t => {
  let finishOldCatalog: ((response: Response) => void) | undefined
  let oldSignal: AbortSignal | null | undefined
  const bot = (projectId: string) => ({
    id: 'shared', projectId, platform: 'qq', displayName: `${projectId} bot`, label: 'QQ',
    enabled: true, configured: true, state: 'connected', config: { enabled: true }, secrets: {},
  })
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    const projectId = url.pathname.split('/')[2]!
    const sessionId = `bot:${projectId}:shared:qq:dm%3Aone`
    if (url.pathname.endsWith('/summary')) return Response.json({ sessions: [{ sessionId, projectId }], nodes: [] })
    if (url.pathname.endsWith('/stages')) return Response.json({ activity: { [sessionId]: { stage: 'tool' } } })
    assert.ok(url.pathname.endsWith('/channels'))
    if (projectId === 'a') {
      oldSignal = init?.signal
      return new Promise<Response>(resolve => { finishOldCatalog = resolve })
    }
    return Response.json({ channels: [bot(projectId)] })
  })
  const props = reactive({
    apiBase: 'http://fixture', project: { id: 'a', name: 'A', createdAt: '' },
    navigationKey: '/projects/a/chat', selectedProjectId: 'a', selectedSessionId: '', remoteFolders: true,
  })
  const state = mountScript(t, 'ProjectGroup.vue', props, undefined, {
    '../composables/useLiveClient.ts': { useLiveClientPool: () => ({ client: () => ({ subscribe: () => ({ close() {} }) }) }) },
  })
  await settle()
  assert.equal(state().stages['bot:a:shared:qq:dm%3Aone'], 'tool', 'Bot catalog latency does not delay stage updates')
  assert.ok(finishOldCatalog)
  props.project = { id: 'b', name: 'B', createdAt: '' }
  await nextTick()
  await settle()
  assert.equal(oldSignal?.aborted, true)
  assert.deepEqual(state().bots, [{ id: 'shared', projectId: 'b', platform: 'qq', displayName: 'b bot' }])
  finishOldCatalog(Response.json({ channels: [bot('a')] }))
  await settle()
  assert.equal(state().bots[0].displayName, 'b bot')
  assert.equal(state().sessions[0].channelAddress.projectId, 'b')
})

test('the reference menu watcher skips the directory without a token but still searches for bare @', async t => {
  let titles = 0
  const props = reactive({
    sessions: Array.from({ length: 1517 }, (_, i) => ({ sessionId: `web:${i}`, get title() { titles++; return `Title ${i}` } })),
    projectId: 'a', sessionId: 'web:0', text: '', active: false, focused: false, selectionStart: 0, selectionEnd: 0,
  })
  const state = mountScript(t, 'SessionReferenceMenu.vue', props)
  props.sessionId = 'web:1'
  await nextTick()
  assert.equal(titles, 0)
  Object.assign(props, { text: '@', selectionStart: 1, selectionEnd: 1 })
  await nextTick()
  assert.equal(state().matches.length, 20)
  assert.ok(titles > 0)
  assert.ok(!state().matches.some((row: { sessionId: string }) => row.sessionId === 'web:1'))
})

test('switching a 1517-row sidebar reuses the ranked inventory, but updates pinned and edited rows', async t => {
  let rankingReads = 0, idReads = 0
  const sessions = Array.from({ length: 1517 }, (_, index) => ({
    get sessionId() { idReads++; return `web:${index}` },
    label: `Chat ${index}`, parentSessionId: null, depth: 0, mode: 'session',
    get lastActivityAt() { rankingReads++; return new Date(1700000000000 - index * 1000).toISOString() },
  }))
  const props = reactive({
    apiBase: 'http://fixture/projects/a/', grouped: true, projectId: 'a', projectName: 'A', sessions,
    activeSessionId: 'web:0', collapsed: new Set<string>(), stages: {}, sessionsLoading: false, sessionsError: '',
  })
  const state = mountScript(t, 'FoldersSidebar.vue', props, undefined, { vue: { ...Vue, onMounted: () => {} },
    '../composables/useLiveClient.ts': { useLiveClientPool: () => ({}) },
  })
  const initial = state().recentChats
  const automations = state().groups.automations
  assert.equal(initial.length, 10)
  assert.ok(rankingReads >= sessions.length)
  rankingReads = idReads = 0
  props.activeSessionId = 'web:9'
  await nextTick()
  assert.equal(state().recentChats, initial)
  assert.equal(rankingReads, 0)
  props.activeSessionId = 'web:1516'
  await nextTick()
  assert.equal(state().recentChats.at(-1).sessionId, 'web:1516')
  assert.equal(state().groups.automations, automations)
  // The ten rows are flattened twice: unified navigation and the scratch list.
  assert.ok(rankingReads <= 20)
  assert.ok(idReads < 200, `Unexpected directory scan: ${idReads} session ID reads`)
  props.sessions[1516]!.label = 'Edited'
  await nextTick()
  assert.equal(state().recentChats.at(-1).label, 'Edited')
  props.sessions.pop()
  await nextTick()
  assert.equal(state().recentChats.at(-1).sessionId, 'web:9')
})

test('folder catalog revision serializes stale lists and moves an agent-created topic into its new folder', async t => {
  const requests: Array<{ signal?: AbortSignal | null; finish: (value: unknown) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: URL, init?: RequestInit) => new Promise<Response>(resolve => {
    if (new URL(url).pathname === '/nodes/v1') { resolve(Response.json({version:1,nodes:[]})); return }
    assert.match(new URL(url).pathname, /^\/projects\/a\/api\/folders$/)
    requests.push({ signal: init?.signal, finish: value => resolve(Response.json(value)) })
  }))
  const props = reactive({
    apiBase: 'http://fixture/projects/a/', grouped: true, projectName: 'A', folderRevision: 0,
    sessions: parseSessionGraph({ sessions: [{ sessionId: 'web:chat-generated', folderId: 'agent-folder', sessionKind: 'topic',
      topic: 'Installer' }], nodes: [] }),
    activeSessionId: 'web:chat-generated', collapsed: new Set<string>(), stages: {}, sessionsLoading: false, sessionsError: '',
  })
  const state = mountScript(t, 'FoldersSidebar.vue', props, undefined, { vue: { ...Vue, onMounted: () => {} },
    '../composables/useLiveClient.ts': { useLiveClientPool: () => ({
      observeHost: (_base: string, callback: (status: unknown) => void) => { callback({phase:'live'}); return () => {} },
      client: () => ({subscribe: () => ({ready: async () => {},close() {}})}),
    }) },
  })
  state().subscribeCatalogs()
  await settle()
  const stale = state().loadFolders()
  assert.equal(requests.length, 1)
  assert.equal(state().groups.chats.length, 1)
  props.folderRevision++
  await nextTick()
  assert.equal(requests[0]!.signal?.aborted, false, 'shared invalidation queues rather than cancelling another lease')
  assert.equal(requests.length, 1, 'no overlapping list requests')
  requests[0]!.finish({ folders: [] })
  await settle()
  assert.equal(requests.length, 2)
  requests[1]!.finish({ folders: [{ id: 'agent-folder', name: 'Agent registered', path: 'C:\\synthetic\\folder', createdAt: '' }] })
  await settle()
  assert.equal(state().groups.chats.length, 0)
  assert.equal(state().groups.folders[0].sessions[0].label, 'Installer')
  await stale
  await settle()
  assert.equal(state().groups.folders[0].folder.id, 'agent-folder', 'A stale list cannot erase the new registration')
})

function mountAgents(t: TestContext, agentName = 'plan', embedded = false, channel: string | null = 'web') {
  const route = reactive({
    params: { projectId: 'owner', section: 'agents' },
    query: { agent: agentName, ...(channel === null ? {} : { channel }), retained: 'yes' } as Record<string, string>,
  })
  const requests: Array<{ path: string; signal?: AbortSignal | null; finish: (body: unknown, status?: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({
      path: String(input), signal: init?.signal,
      finish: (body, status = 200) => resolve(Response.json(body, { status })),
    })
  }))
  const replace = async (location: { params?: { projectId: string; section: string }; query: Record<string, string> }) => {
    route.params = { ...route.params, ...location.params }
    route.query = location.query
    await nextTick()
  }
  const state = mountScript(t, 'AgentsTab.vue', { apiBase: 'http://fixture/projects/owner/', ...(embedded ? { agentName, active: true } : {}) }, undefined, {
    'vue-router': { useRoute: () => route, useRouter: () => ({ replace }) },
  })
  const agents = ['explore', 'plan', 'general'].map(name => ({ name, description: name, source: 'builtin', canSpawn: false }))
  requests[0].finish(agents)
  return { state, requests, route, agents }
}

test('agent previews default to web and do not offer the retired heartbeat channel', async t => {
  const { state, requests, route } = mountAgents(t, 'plan', false, null)
  await settle()
  assert.deepEqual(state().channels, ['web', 'discord', 'wechat', 'feishu'])
  assert.match(requests[1].path, /\/plan\/context\?channel=web$/)
  route.query.channel = 'heartbeat'
  await settle()
  assert.equal(state().channel, 'web')
  assert.equal(requests.length, 2, 'The legacy query resolves to the same web preview')
})

test('embedded Agent previews also fall back to web for a legacy heartbeat query', async t => {
  const { state, requests, route } = mountAgents(t, 'plan', true, 'heartbeat')
  await settle()
  state().activeTab = 'tools'
  await settle()
  assert.match(requests[1].path, /\/plan\/context\?channel=web$/)
  assert.equal(route.query.channel, 'heartbeat', 'Embedded inspection does not rewrite the containing route')
})

test('agent deep links load only the requested context and retain details during selection', async t => {
  const { state, requests, route, agents } = mountAgents(t)
  await settle()
  assert.equal(requests.length, 2, 'Do not load the first agent before restoring the deep link')
  assert.match(requests[1].path, /\/plan\/context\?channel=web$/)
  const tools = [{ name: 'read', description: 'Read a file' }]
  requests[1].finish({ systemPrompt: 'Plan prompt', tools })
  await settle()
  state().selectAgent(agents[2])
  await settle()
  assert.equal(route.query.agent, 'general')
  assert.equal(route.params.projectId, 'owner')
  assert.equal(route.query.retained, 'yes')
  assert.equal(state().loadingContext, true)
  assert.equal(state().selected.name, 'plan', 'Keep the old heading paired with its content while loading')
  assert.equal(state().renderedSystemPrompt, 'Plan prompt', 'Do not collapse the prompt card between selections')
  assert.deepEqual(state().resolvedTools, tools)
  state().selectAgent(agents[2])
  await settle()
  assert.equal(requests.length, 3, 'Reselecting the pending agent must not duplicate the request')
  requests[2].finish({ systemPrompt: 'General prompt', tools: [] })
  await settle()
  assert.equal(state().selected.name, 'general')
  assert.equal(state().renderedSystemPrompt, 'General prompt')
  assert.equal(state().loadingContext, false)
  state().selectAgent(agents[2])
  await settle()
  assert.equal(requests.length, 3, 'Reselecting the displayed agent must not reload it')
})

test('agent route and channel changes cancel stale contexts without letting late responses win', async t => {
  const { state, requests, route, agents } = mountAgents(t)
  await settle()
  requests[1].finish({ systemPrompt: 'Initial', tools: [] })
  await settle()
  state().selectAgent(agents[0])
  await settle()
  route.query.agent = 'general'
  await settle()
  assert.equal(requests[2].signal?.aborted, true)
  requests[2].finish({ systemPrompt: 'Stale explore', tools: [] })
  await settle()
  assert.equal(state().renderedSystemPrompt, 'Initial')
  assert.equal(state().loadingContext, true)
  route.query.channel = 'discord'
  await settle()
  assert.equal(state().channel, 'discord')
  assert.equal(requests[3].signal?.aborted, true)
  assert.match(requests[4].path, /\/general\/context\?channel=discord$/)
  requests[4].finish({ systemPrompt: 'Latest general', tools: [] })
  await settle()
  requests[3].finish({ systemPrompt: 'Wrong channel', tools: [] })
  await settle()
  assert.equal(state().selected.name, 'general')
  assert.equal(state().renderedSystemPrompt, 'Latest general')
  state().channel = 'feishu'
  await settle()
  assert.equal(route.query.channel, 'feishu')
  assert.equal(route.query.retained, 'yes')
  assert.equal(requests.length, 6, 'Changing the selector fetches context only once')
})

test('failed agent contexts preserve the displayed details and can be retried', async t => {
  const { state, requests, agents } = mountAgents(t)
  await settle()
  requests[1].finish({ systemPrompt: 'Initial', tools: [] })
  await settle()
  state().selectAgent(agents[0])
  await settle()
  requests[2].finish({ error: 'unavailable' }, 503)
  await settle()
  assert.equal(state().selected.name, 'plan')
  assert.equal(state().renderedSystemPrompt, 'Initial')
  assert.match(state().contextError, /503/)
  assert.equal(state().loadingContext, false)
  state().retryContext()
  await settle()
  assert.equal(requests.length, 4)
  requests[3].finish({ systemPrompt: 'Recovered', tools: [] })
  await settle()
  assert.equal(state().selected.name, 'explore')
  assert.equal(state().contextError, '')
})

test('agent entry without a selection loads the default once and aborts pending work on unmount', async t => {
  const { state, requests, route } = mountAgents(t, '')
  await settle()
  assert.equal(route.query.agent, 'explore')
  assert.equal(requests.length, 2)
  assert.match(requests[1].path, /\/explore\/context\?channel=web$/)
  assert.equal(state().loadingContext, true)
  state.unmount()
  assert.equal(requests[1].signal?.aborted, true)
  requests[1].finish({ systemPrompt: 'Late response', tools: [] })
  await settle()
})

test('agent Knowledge entry opens the definition and only resolves context when inspecting', async t => {
  const { state, requests, route } = mountAgents(t, 'plan', true)
  await settle()
  assert.equal(state().activeTab, 'definition')
  assert.equal(state().requestedAgent.name, 'plan')
  assert.match(requests[0].path, /\/api\/agent-types\?definition=plan$/)
  assert.equal(requests.length, 1)
  state().activeTab = 'tools'
  await settle()
  assert.match(requests[1].path, /\/plan\/context\?channel=web$/)
  state().channel = 'discord'
  await settle()
  assert.equal(requests[1].signal?.aborted, true)
  assert.match(requests[2].path, /\/plan\/context\?channel=discord$/)
  assert.equal(route.query.channel, 'web', 'Inspection does not change the workspace route')
})

test('Attention stages only in the focused global composer, preserving draft ownership across navigation', async t => {
  const route = reactive({ name: 'attention', fullPath: '/attention', params: {}, query: {} as Record<string, string> })
  const props = reactive({ apiBase: 'http://fixture', visible: true })
  const pushes: unknown[] = []
  const navigate = async (location: { name: string; query?: Record<string, string> }) => {
    pushes.push(location)
    Object.assign(route, { name: location.name, query: location.query ?? {}, fullPath: `/${location.name}` })
    await nextTick()
  }
  const state = mountScript(t, 'ProjectsWorkspace.vue', props, undefined, {
    vue: { ...Vue, onMounted: () => {} },
    '../composables/useInbox.ts': { useInbox: () => ({}) },
    'vue-router': { useRoute: () => route, useRouter: () => ({ push: navigate, replace: navigate }) },
    '../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ mode: 'main' }) },
    '../projects.ts': {
      ...projectsModule,
      createProjectsClient: () => ({ list: async () => [{ id: 'a', name: 'A', createdAt: '' }] }),
    },
  })
  await state().refresh()
  state().setComposeView({ focus() {} })
  const stage = state().startAttentionDraft
  assert.equal(await stage('b', 'invalid'), false)
  assert.equal(await stage('a', '  '), false)
  assert.deepEqual(pushes, [])
  assert.equal(await stage('', ' first '), true)
  assert.deepEqual(pushes, [{ name: 'projects', query: { compose: '1' } }])
  assert.deepEqual(state().composeTarget, { projectId: '' }, 'even a lone project is not an explicit choice')
  assert.equal(await stage('', 'hidden'), false)
  await navigate({ name: 'attention' })
  assert.equal(await stage('a', 'other owner'), false)
  assert.equal(state().composeText, ' first ')
  state().composeText = ''
  assert.equal(await stage('a', 'one'), true)
  assert.deepEqual(state().composeTarget, { projectId: 'a' })
  await navigate({ name: 'attention' })
  state().composeFiles = [new File(['x'], 'x.txt')]
  assert.equal(await stage('a', 'attachment'), false)
  state().composeFiles = []
  assert.equal(await stage('a', 'two'), true)
  assert.equal(state().composeText, 'one\n\ntwo')
  await navigate({ name: 'attention' })
  state().projects = [...state().projects, { id: 'b', name: 'B', createdAt: '' }]
  assert.equal(await stage('b', 'wrong project'), false)
  assert.equal(await stage('', 'not addressed'), false)
  assert.deepEqual(state().composeTarget, { projectId: 'a' })
  const leaving = stage('a', 'late')
  props.visible = false
  assert.equal(await leaving, false)
  assert.equal(state().composeText, 'one\n\ntwo')
  assert.equal(state().resources.length, 0)
})

test('automation overview creates no draft and run navigation retains project-qualified conversation resources', async t => {
  const route = reactive({
    name: 'chat', fullPath: '/projects/a/chat?automation=daily',
    params: { projectId: 'a', sessionId: '' }, query: { automation: 'daily' } as Record<string, string>,
  })
  type Location = { params?: { projectId?: string; sessionId?: string }; query?: Record<string, string> }
  const navigate = async (location: Location) => {
    route.params = { ...route.params, ...location.params, sessionId: location.params ? location.params.sessionId ?? '' : route.params.sessionId }
    route.query = location.query ?? {}
    route.fullPath = JSON.stringify([route.params, route.query])
    await nextTick()
  }
  const state = mountScript(t, 'ProjectsWorkspace.vue', { apiBase: 'http://fixture', visible: true }, undefined, {
    vue: { ...Vue, onMounted: () => {} },
    'vue-router': { useRoute: () => route, useRouter: () => ({ push: navigate, replace: navigate }) },
    '../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ mode: 'main' }) },
    '../projects.ts': {
      ...projectsModule,
      createProjectsClient: () => ({ list: async () => ['a', 'b'].map(id => ({ id, name: id, createdAt: '2026-09-16' })) }),
    },
  })
  await state().refresh()
  assert.equal(state().selected, undefined)
  assert.equal(state().resources.length, 0, 'An automation is not an unsent chat')
  state().openAutomationRun('cron:run-one')
  await nextTick()
  const first = state().selected
  assert.equal(first.sessionId, 'cron:run-one')
  state().openAutomationRun('cron:run-two')
  await nextTick()
  assert.equal(state().resources.length, 2)
  state().showAutomation('a', 'daily')
  await nextTick()
  assert.equal(state().selected, undefined)
  assert.equal(state().resources.length, 2, 'Overview does not discard cached runs')
  state().openAutomationRun('cron:run-one')
  await nextTick()
  assert.equal(state().selected, first)
  state().showAutomation('b', 'daily')
  await nextTick()
  state().openAutomationRun('cron:run-one')
  await nextTick()
  assert.notEqual(state().selected.key, first.key, 'Matching run IDs across projects stay separate')
  state().identifyAutomation('a', 'cron:run-one', 'wrong-job')
  assert.equal(state().automation.projectId, 'b')
  assert.equal(state().automation.id, 'daily')
  state().startDraft('b')
  await nextTick()
  assert.equal(state().automation, undefined)
  assert.equal(state().selected.sessionId, '')
  assert.equal(route.query.automation, undefined)
})

test('Knowledge opens in the owning conversation, preserves drafts and cannot navigate from a hidden resource', async t => {
  const route = reactive({
    name: 'chat', fullPath: '/projects/a/chat', params: { projectId: 'a', sessionId: '' },
    query: {} as Record<string, string | undefined>,
  })
  type Location = { params?: { projectId?: string; sessionId?: string }; query?: Record<string, string | undefined> }
  const navigate = async (location: Location) => {
    route.params = { ...route.params, ...location.params, sessionId: location.params ? location.params.sessionId ?? '' : route.params.sessionId }
    route.query = location.query ?? {}
    route.fullPath = JSON.stringify([route.params, route.query])
    await nextTick()
  }
  const state = mountScript(t, 'ProjectsWorkspace.vue', { apiBase: 'http://fixture', visible: true }, undefined, {
    vue: { ...Vue, onMounted: () => {} },
    'vue-router': { useRoute: () => route, useRouter: () => ({ push: navigate, replace: navigate }) },
    '../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ mode: 'main', uiScopes: ['main:admin'] }) },
    '../projects.ts': {
      ...projectsModule,
      createProjectsClient: () => ({ list: async () => ['a', 'b'].map(id => ({ id, name: id, createdAt: '' })) }),
    },
  })
  await state().refresh()
  const draft = state().selected
  state().openKnowledge('a')
  await nextTick()
  assert.equal(state().selected, draft)
  assert.equal(state().resources.length, 1)
  assert.equal(route.query.panel, 'knowledge')
  assert.deepEqual(draft.knowledgeRequest, { entryId: undefined })
  state().knowledgeNavigation(draft, true, 'memory/topics/a.md')
  await nextTick()
  assert.equal(draft.knowledgeRequest.entryId, 'memory/topics/a.md')
  state().prepared(draft.key, 'web:new')
  await nextTick()
  assert.equal(state().selected, draft)
  assert.equal(route.params.sessionId, 'web:new')
  assert.equal(route.query.panel, 'knowledge', 'Delayed draft preparation preserves the selected document')
  state().openKnowledge('b')
  await nextTick()
  const other = state().selected
  assert.notEqual(other.key, draft.key)
  assert.equal(other.projectId, 'b')
  state().knowledgeNavigation(draft, false)
  await nextTick()
  assert.equal(route.query.panel, 'knowledge', 'Hidden tabs cannot clear the current project route')
  state().knowledgeNavigation(other, false)
  await nextTick()
  assert.equal(route.query.panel, undefined)
  assert.equal(other.knowledgeRequest, undefined)
  state().openKnowledge('a')
  await nextTick()
  assert.equal(state().selected, draft, 'Reopen uses the existing conversation, not another draft')
  assert.equal(state().resources.length, 2)
})

test('project deletion removes its mounted resources and returns to projects without discarding another project', async t => {
  const route = reactive({
    name: 'chat', fullPath: '/projects/a/chat', params: { projectId: 'a', sessionId: '' },
    query: {} as Record<string, string | undefined>,
  })
  type Location = { name?: string; params?: { projectId?: string; sessionId?: string }; query?: Record<string, string | undefined> }
  const navigate = async (location: Location) => {
    route.name = location.name ?? route.name
    route.params = { projectId: location.params?.projectId ?? '', sessionId: location.params?.sessionId ?? '' }
    route.query = location.query ?? {}
    route.fullPath = JSON.stringify([route.name, route.params, route.query])
    await nextTick()
  }
  let catalog = ['a', 'b']
  const state = mountScript(t, 'ProjectsWorkspace.vue', { apiBase: 'http://fixture', visible: true }, undefined, {
    vue: { ...Vue, onMounted: () => {} },
    'vue-router': { useRoute: () => route, useRouter: () => ({ push: navigate, replace: navigate }) },
    '../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ mode: 'main', uiScopes: ['main:admin'] }) },
    '../projects.ts': {
      ...projectsModule, createProjectsClient: () => ({ list: async () => catalog.map(id => ({ id, name: id, createdAt: '' })) }),
    },
  })
  await state().refresh()
  const draftA = state().selected
  state().startDraft('b')
  await nextTick()
  const draftB = state().selected
  state().navigate('a', 'web:one')
  await nextTick()
  state().dashboardVisibility.set(draftA.key, false)
  catalog = ['b']
  state().projectDeleted('a')
  await nextTick()
  assert.equal(route.name, 'projects')
  assert.equal(state().selected, undefined)
  assert.deepEqual(state().resources, [draftB])
  assert.equal(state().dashboardVisibility.has(draftA.key), false)
  assert.match(state().notice, /Working folders.*kept/)
  await state().refresh()
  assert.deepEqual(state().projects.map((project: { id: string }) => project.id), ['b'])
})

test('run ownership is canonicalized only from a known graph row and reidentified after route metadata changes', async t => {
  const association = { jobId: 'daily', name: 'Daily review', runId: 'run', startedAt: '2026-09-16T00:00:00Z', contextMode: 'fresh' }
  t.mock.method(globalThis, 'fetch', async (input: URL) => Response.json(input.pathname.endsWith('/summary')
    ? { sessions: [{ sessionId: 'cron:run', automation: association }, { sessionId: 'web:chat-normal' }], nodes: [] }
    : { activity: {} }))
  const events: Array<[string, string | undefined]> = []
  const props = reactive({
    apiBase: 'http://fixture', project: { id: 'a', name: 'A', createdAt: '2026-09-16' },
    navigationKey: '/projects/a/chat/cron:run',
    selectedProjectId: 'a', selectedSessionId: 'cron:run', selectedAutomationId: undefined as string | undefined, remoteFolders: false,
    onSessionAutomation: (sessionId: string, jobId?: string) => events.push([sessionId, jobId]),
  })
  mountScript(t, 'ProjectGroup.vue', props)
  await settle()
  assert.deepEqual(events.at(-1), ['cron:run', 'daily'])
  props.selectedAutomationId = 'wrong-link'
  await nextTick()
  assert.deepEqual(events.at(-1), ['cron:run', 'daily'])
  const known = events.length
  props.selectedSessionId = 'not-in-the-snapshot'
  await nextTick()
  assert.equal(events.length, known, 'A missing row cannot erase an explicit deep-link association')
  props.selectedSessionId = 'web:chat-normal'
  await nextTick()
  assert.deepEqual(events.at(-1), ['web:chat-normal', undefined])
})

test('session headers retain resolved context on activation and refresh but never across identity changes', async t => {
  const requests: Array<{ signal?: AbortSignal | null; finish: (value: unknown, status?: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ signal: init?.signal, finish: (value, status = 200) => resolve(Response.json(value, { status })) })
  }))
  const props = reactive({
    apiBase: 'http://fixture/projects/a', sessionId: 'heartbeat:reflector-one',
    name: 'Reflection one', physicalId: null as string | null, revision: 0, active: true,
  })
  const details = {
    sessionId: props.sessionId, name: 'Reflection one',
    workdir: { kind: 'local', displayPath: 'C:\\synthetic\\Home' },
    usage: null, usageScope: 'session', context: { usedTokens: null, windowTokens: null },
  }
  const state = mountScript(t, 'SessionHeading.vue', props)
  requests[0].finish(details)
  await settle()
  assert.equal(state().folder, 'Home')
  props.active = false
  await nextTick()
  assert.equal(state().folder, 'Home')
  props.active = true
  await nextTick()
  assert.equal(state().loading, true)
  assert.equal(state().folder, 'Home')
  requests[1].finish({ error: 'unavailable' }, 503)
  await settle()
  assert.equal(state().folder, 'Home')
  assert.match(state().error, /unavailable/)
  props.revision++
  await nextTick()
  assert.equal(state().folder, 'Home')
  props.apiBase = 'http://fixture/projects/b'
  await nextTick()
  assert.equal(requests[2].signal?.aborted, true)
  assert.equal(state().details, null)
  requests[2].finish(details)
  await settle()
  assert.equal(state().details, null, 'Late old-org details cannot repopulate the new identity')
  requests[3].finish({ ...details, workdir: { kind: 'local', displayPath: 'C:\\synthetic\\OtherHome' } })
  await settle()
  assert.equal(state().folder, 'OtherHome')
  props.physicalId = 'earlier-segment'
  await nextTick()
  assert.equal(state().details, null)
})

test('folder ownership confirmation preserves the source scope, blocks duplicate submits and surfaces busy failures', async t => {
  const project = { id: 'a', name: 'Original', createdAt: '2026-09-15' }
  const target = { id: 'b', name: 'Destination', createdAt: '2026-09-15' }
  const folder = { id: 'folder', name: 'Folder', path: 'C:\\synthetic\\folder', createdAt: '2026-09-15', projectId: 'a' }
  const requests: Array<{ path: string; init?: RequestInit; resolve: (response: Response) => void }> = []
  t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ path: String(input), init, resolve })
  }))
  const changed: unknown[] = []
  const state = mountScript(t, 'FolderOwnershipDialog.vue', {
    apiBase: 'http://fixture', project, projects: [project, target], folder, action: 'move',
    onChanged: (value: unknown) => { changed.push(value) },
  }, undefined, { vue: { ...Vue, onMounted: () => {} } })
  assert.deepEqual(state().targets.map((org: { id: string }) => org.id), ['b'])
  await state().submit()
  assert.equal(requests.length, 0)
  state().targetId = 'b'
  const first = state().submit()
  await state().submit()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].path, 'http://fixture/projects/a/api/folders/folder/move')
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), { targetProjectId: 'b' })
  requests[0].resolve(Response.json({ error: 'folder_busy', message: 'Stop active work in this folder.' }, { status: 409 }))
  await first
  assert.equal(state().busy, false)
  assert.match(state().error, /Stop active work/)
  assert.deepEqual(changed, [])
  const retry = state().submit()
  requests[1].resolve(Response.json({ projectId: 'b', folder: { ...folder, id: 'moved', projectId: 'b' } }))
  await retry
  assert.equal(changed.length, 1)
  assert.equal(state().error, '')
})

test('model selector only loads when opened and refreshes invalidated choices while open', async t => {
  const revision = ref(0)
  const options = ref<string[]>([])
  let reads = 0
  let failure = false
  const selection: ModelSelection = {
    current: ref('current-model'), options, disabled: ref(false), loading: ref(false), error: ref(''),
    catalogRevision: revision,
    async loadCatalog() {
      reads++
      if (failure) throw new Error('Unavailable')
      options.value = ['available-model']
    },
    async select() {},
  }
  const state = mountScript(t, 'ModelSelector.vue', { settings: {} }, undefined,
    { '../model-selection.ts': { ...modelSelectionModule, useModelSelection: () => selection } })
  revision.value++
  await nextTick()
  assert.equal(reads, 0)
  assert.deepEqual(state().allOptions, ['current-model'])
  state().resetMenu()
  await settle()
  assert.equal(reads, 1)
  assert.deepEqual(state().allOptions, ['available-model', 'current-model'])
  failure = true
  revision.value++
  await settle()
  assert.equal(state().catalogError, 'Unavailable')
  assert.equal(selection.error.value, '', 'Catalog errors do not become conversation defaults errors')
  failure = false
  state().catalogRetry++
  await settle()
  assert.equal(reads, 3)
  assert.equal(state().catalogError, '')
})

test('concurrent model providers retain their immutable org base and ignore another org late load or choices', async t => {
  const requests: Array<{ path: string; resolve: (body: unknown) => void }> = []
  const requested = new EventTarget()
  t.mock.method(globalThis, 'fetch', (input: URL) => new Promise<Response>(resolve => {
    requests.push({ path: input.pathname, resolve: body => resolve(Response.json(body)) })
    requested.dispatchEvent(new Event(input.pathname))
  }))
  const pool = { client: () => ({ subscribe: () => ({ ready: async () => {}, close() {} }) }),
    onDispose: (dispose: () => void) => { t.after(dispose); return () => {} },
  }
  const mocks = { '../composables/useLiveClient.ts': { useLiveClientPool: () => pool } }
  let a!: ModelSelection, b!: ModelSelection
  const probe = (capture: (selection: ModelSelection) => void) => defineComponent({
    setup() { const selection = useModelSelection(); assert.ok(selection); capture(selection); return () => null },
  })
  const stateA = mountScript(t, 'ProjectConversation.vue',
    { apiBase: 'http://fixture/projects/a/', projectId: 'a', projectName: 'Same', sessionId: '', visible: true },
    probe(selection => { a = selection }), mocks)
  const stateB = mountScript(t, 'ProjectConversation.vue',
    { apiBase: 'http://fixture/projects/b/', projectId: 'b', projectName: 'Same', sessionId: '', visible: true },
    probe(selection => { b = selection }), mocks)
  async function finish(path: string, body: unknown) {
    if (!requests.some(item => item.path === path)) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          requested.removeEventListener(path, received)
          reject(new Error(`No request for ${path}; saw ${requests.map(item => item.path).join(', ')}`))
        }, 2000)
        function received() { clearTimeout(timeout); resolve() }
        requested.addEventListener(path, received, { once: true })
      })
    }
    const request = requests.find(item => item.path === path)
    assert.ok(request)
    request.resolve(body)
  }
  const defaultsA = stateA().load()
  const defaultsB = stateB().load()
  await finish('/projects/b/api/config', config('b-default'))
  await defaultsB
  assert.equal(b.current.value, 'b-default')
  assert.equal(requests.some(item => item.path.endsWith('/api/models')), false)
  const bCatalog = b.loadCatalog!()
  await finish('/projects/b/api/models', { models: ['b-default', 'b-choice'] })
  await bCatalog
  assert.deepEqual(b.options.value, ['b-default', 'b-choice'])
  await b.select('b-choice')
  await finish('/projects/a/api/config', config('a-default'))
  await defaultsA
  assert.equal(a.current.value, 'a-default')
  assert.deepEqual(a.options.value, [])
  const aCatalog = a.loadCatalog!()
  await finish('/projects/a/api/models', { models: ['a-default', 'a-choice'] })
  await aCatalog
  assert.deepEqual(a.options.value, ['a-default', 'a-choice'])
  assert.equal(b.current.value, 'b-choice')
  await a.select('a-choice')
  requests.length = 0
  stateA().defaultsChanged(new Event('shadow:config-changed'))
  const retry = stateA().load()
  await finish('/projects/a/api/config', config('a-new-default'))
  await retry
  assert.equal(a.current.value, 'a-choice', 'Reload must not overwrite a pending conversation model choice')
  assert.equal(b.current.value, 'b-choice')
})

test('same-platform bot editors retain separate unsaved names and secrets during status refresh', async t => {
  const bot = (id: string): BotInstanceStatus => ({
    id, projectId: 'a', platform: 'qq', displayName: 'Same bot', label: 'QQ', enabled: false, configured: true,
    state: 'disabled', config: { appId: id }, secrets: { secret: true },
  })
  let bots = [bot('one'), bot('two')]
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    assert.equal(input.pathname, '/projects/a/api/channels')
    return Response.json({ channels: bots })
  })
  const state = mountScript(t, 'ChannelsView.vue', { apiBase: 'http://fixture/projects/a/', projectId: 'a', active: true, available: true })
  await settle()
  state().configure(state().channels[0])
  state().drafts.one.displayName = 'Edited first bot'
  state().drafts.one.secret = 'synthetic one'
  state().configure(state().channels[1])
  state().drafts.two.secret = 'synthetic two'
  bots = bots.map(item => ({ ...item, state: 'connecting' }))
  await state().refresh(true)
  await nextTick()
  assert.equal(state().drafts.one.displayName, 'Edited first bot')
  assert.equal(state().drafts.one.secret, 'synthetic one')
  assert.equal(state().drafts.two.secret, 'synthetic two')
  assert.equal(state().channels[0].state, 'connecting')
})

test('connected Child with empty legacy scopes loads and saves project settings while preserving drafts', async t => {
  const requests: Array<{ path: string; method?: string; body: unknown }> = []
  t.mock.method(globalThis, 'fetch', async (input: URL, init?: RequestInit) => {
    if (input.pathname === '/api/projects') return Response.json({ projects: [{ id: 'a', name: 'Project A', createdAt: '2026-09-14' }] })
    if (input.pathname === '/projects/a/api/config') return Response.json(config('a-default'))
    requests.push({ path: input.pathname, method: init?.method, body: JSON.parse(String(init?.body)) })
    return Response.json({ automation: { id: 'learning:reflector' } })
  })
  const state = mountScript(t, 'ProjectSettings.vue',
    { apiBase: 'http://fixture/projects/a/', hostApiBase: 'http://fixture', projectId: 'a' }, undefined, {
      'vue-router': { useRoute: () => ({ name: 'project-settings', params: { projectId: 'a', section: 'general' } }) },
      '../composables/useLiveClient.ts': { useLiveClientPool: () => ({
        client: () => ({ subscribe: () => ({ ready: async () => {}, close() {} }) }),
        observeHost: () => () => {},
      }) },
      '../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ mode: 'child', mainConnection: 'connected', uiScopes: [] }) },
    })
  await settle()
  assert.equal(state().available, true)
  assert.equal(state().project.id, 'a')
  state().name = 'Unsaved project name'
  const job = { id: 'learning:reflector', source: 'learning', schedule: 'Context-driven', configuredEnabled: true,
    enabled: false, disabledByGlobal: true, editable: true, canToggle: false }
  const jobs = ref([job])
  let refreshed = 0
  const control = mountScript(t, 'ReflectionPreference.vue', { apiBase: 'http://fixture/projects/a/' }, undefined, {
    '../composables/useAutomationCatalog.ts': { useAutomationCatalog: () => ({
      enabled: ref(true), loading: ref(false), error: ref(''), jobs, refresh: () => refreshed++,
    }) },
  })
  assert.equal(control().configured, true, 'Use preference even when globally disabled')
  await control().toggle()
  assert.equal(requests.length, 0)
  jobs.value = [{ ...job, canToggle: true }]
  await control().toggle()
  assert.equal(control().failed, false)
  assert.equal(refreshed, 1)
  assert.deepEqual(requests, [{ path: '/projects/a/api/automations/learning%3Areflector', method: 'PATCH', body: { enabled: false } }])
  assert.equal(state().name, 'Unsaved project name')
})

test('offline Child project settings retain connection availability guard', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({}) })
  const state = mountScript(t, 'ProjectSettings.vue',
    { apiBase: 'http://fixture/projects/a/', hostApiBase: 'http://fixture', projectId: 'a' }, undefined, {
      'vue-router': { useRoute: () => ({ name: 'project-settings', params: { projectId: 'a' } }) },
      '../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ mode: 'child', mainConnection: 'offline', uiScopes: [] }) },
    })
  await settle()
  assert.equal(state().available, false)
  await state().load()
  assert.equal(calls, 0)
  assert.match(state().error, /Main is unavailable/)
})

test('a failed project exposes a real retry and refreshes only its own conversation resources', async t => {
  let ready = false
  t.mock.method(globalThis, 'fetch', async (input: URL, init?: RequestInit) => {
    if (input.pathname === '/api/projects/a/retry') {
      assert.equal(init?.method, 'POST')
      ready = true
      return Response.json({ state: 'ready' })
    }
    if (input.pathname === '/api/projects/a/status') return Response.json({ state: 'failed' })
    assert.ok(input.pathname.startsWith('/projects/a/'))
    if (!ready) return new Response('', { status: 503 })
    return Response.json(input.pathname.endsWith('/summary')
      ? { sessions: [{ sessionId: 'web:chat-a' }], nodes: [] } : { activity: {} })
  })
  const state = mountScript(t, 'ProjectGroup.vue', {
    apiBase: 'http://fixture', project: { id: 'a', name: 'A', createdAt: '2026-09-14' },
    navigationKey: '/projects/b/chat/web:chat-b',
    selectedProjectId: 'b', selectedSessionId: 'web:chat-b', remoteFolders: true,
  })
  await settle()
  assert.equal(state().runtimeState, 'failed')
  assert.match(state().error, /Retry project startup/)
  await state().retryRuntime()
  assert.equal(state().runtimeState, 'ready')
  assert.equal(state().error, '')
  assert.equal(state().sessions[0].sessionId, 'web:chat-a')
})

test('learning status polling cancels hidden project requests and rejects their late results', async t => {
  const requests: Array<{ path: string; signal: AbortSignal; resolve: (body: unknown) => void }> = []
  t.mock.method(globalThis, 'fetch', (input: URL, init?: RequestInit) => new Promise<Response>(resolve => {
    assert.ok(init?.signal)
    requests.push({ path: input.pathname, signal: init.signal, resolve: body => resolve(Response.json(body)) })
  }))
  const a = reactive({ apiBase: 'http://fixture/projects/a/', projectId: 'a', active: true })
  const b = reactive({ apiBase: 'http://fixture/projects/b/', projectId: 'b', active: false })
  const stateA = mountScript(t, 'LearningRuntimeStatus.vue', a)
  const stateB = mountScript(t, 'LearningRuntimeStatus.vue', b)
  assert.equal(requests.length, 1)
  a.active = false
  b.active = true
  await nextTick()
  assert.equal(requests[0].signal.aborted, true)
  assert.deepEqual(requests.map(request => request.path), ['/projects/a/api/learning', '/projects/b/api/learning'])
  const pipeline = { intervalMs: 60_000, pending: false, dispatching: false }
  for (const [index, projectId] of ['a', 'b'].entries()) {
    requests[index].resolve({ projectId, enabled: true, stopped: false, pipelines: {
      reflector: pipeline, encapsulator: pipeline, soulReflector: pipeline,
    } })
  }
  await settle()
  assert.equal(stateA().status, undefined)
  assert.equal(stateB().status.projectId, 'b')
  b.active = false
  await nextTick()
  assert.equal(stateB().status, undefined)
})


test('project creation can be cancelled and reopened without a stale draft', async t => {
  const state = mountScript(t, 'ProjectsWorkspace.vue', { apiBase: 'http://fixture', visible: true }, undefined, {
    vue: { ...Vue, onMounted() {} },
    'vue-router': { useRoute: () => reactive({ name: 'chat', fullPath: '/', params: {}, query: {} }), useRouter: () => ({}) },
    '../composables/useInstallationContext.ts': { useInstallationContext: () => ref({ mode: 'main' }) },
    '../projects.ts': { ...projectsModule, createProjectsClient: () => ({ list: async () => [] }) },
  })
  await state().openCreateProject()
  state().name = 'Discard me'
  state().cancelCreateProject()
  assert.equal(state().creating, false)
  assert.equal(state().name, '')
  await state().openCreateProject()
  assert.equal(state().creating, true)
  assert.equal(state().name, '')
  state().saving = true
  state().name = 'Pending'
  state().cancelCreateProject()
  assert.equal(state().creating, true, 'An in-flight save must not pretend to be cancelled')
  assert.equal(state().name, 'Pending')
  state().saving = false
  state().cancelCreateProject()
  await nextTick()
})


test('retired workflow links open audit runs without exposing the schedules as live workflows', async t => {
  const definitions = ['learning:reflector', 'default:reflection-diary-v1', 'learning:encapsulator'].map(id => ({
    id: `schedule:${id}`, source: { kind: 'schedule', id }, revision: 1, enabled: true, nodes: [{ kind: 'schedule-action' }],
  }))
  const jobs = ref([{ id: 'learning:encapsulator', name: 'Dreaming', enabled: true, editable: true, workflow: { id: definitions[2]!.id } }])
  const route = reactive({ name: 'project-workflows', params: { projectId: 'a' }, fullPath: '/a', query: { workflow: definitions[0]!.id, run: 'old' } })
  const owner = { acquire: (_base: string, _project: string, query?: { workflow: string }) => ({
    state: ref({ value: { definitions, runs: query ? [{ id: 'old', workflow: query.workflow, status: 'blocked', definition: definitions.find(flow => flow.id === query.workflow) }] : [] } }),
    release() {},
  }) }
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => { requests++; return Response.json({}) })
  const state = mountScript(t, 'WorkflowManager.vue', { apiBase: 'https://fixture.test/projects/a', projectId: 'a' }, undefined, {
    'vue-router': { useRoute: () => route, useRouter: () => ({}) },
    '../stores/workflow.ts': { useWorkflowResourceStore: () => ({ owner }) },
    '../composables/useAutomationCatalog.ts': { useAutomationCatalog: () => ({ jobs, error: ref(''), loaded: ref(true), loading: ref(false) }) },
  })
  for (const flow of definitions.slice(0, 2)) {
    route.query.workflow = flow.id
    await nextTick()
    assert.equal(state().selectedRun.workflow, flow.id)
    assert.equal(state().retired, true)
    assert.equal(state().selectedControl, undefined)
    assert.equal(state().referenceSelection, undefined)
    assert.equal(state().canvasFlows.length, 1)
    assert.equal(state().canvasFlows[0].conversation.automationId, 'learning:encapsulator')
    await state().operate('resume', flow.id)
    await state().operate('retry', 'old')
  }
  assert.equal(requests, 0)
})
