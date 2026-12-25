import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createRenderer, defineComponent, h, nextTick, reactive, type Component } from 'vue'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import type { ConversationStartState } from './conversation-start-context.ts'
import { parseWorkView } from './work-alignment.ts'

// The mounted SFC fixture also loads dependencies through CommonJS.
const { conversationStartKey } = createRequire(import.meta.url)('./conversation-start-context.ts') as typeof import('./conversation-start-context.ts')

interface ElementNode {
  tag: string
  text: string
  props: Record<string, unknown>
  children: ElementNode[]
  style: Record<string, string>
  parent?: ElementNode
}
const element = (tag: string, text = ''): ElementNode => ({ tag, text, props: {}, children: [], style: {} })
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }

test('rendered chat task status stays absent for ordinary conversation, refreshes on facts and releases hidden reads', async t => {
  const requests: Array<{ url: string; signal: AbortSignal; finish: (data: unknown, status?: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ url: String(url), signal: init.signal!, finish: (data, status = 200) => resolve(Response.json(data, { status })) })
  }))
  const opened: string[] = []
  let notify: ((value: { payload: unknown }) => void) | undefined
  const pool = { client: () => ({ subscribe: (_: unknown, observer: { event: typeof notify }) => {
    notify = observer.event
    return { ready: async () => {}, close: () => { notify = undefined } }
  } }) }
  const invalidate = () => notify?.({ payload: { event: 'invalidate', sessionId: 'web:one', changes: ['work'] } })
  const view = mount(t, 'SessionWorkStatus.vue', { apiBase: 'http://fixture/projects/a', sessionId: 'web:one',
    active: true, revision: 0, onOpen: (key: string) => opened.push(key) }, pool)
  const read = async () => { await new Promise(resolve => setTimeout(resolve, 70)); await settle() }
  await read()
  assert.equal(requests[0].url, 'http://fixture/projects/a/api/sessions/web%3Aone/work?history=0')
  requests[0].finish({ records: [], effects: [] }); await settle()
  assert.equal(view.nodes().filter(node => node.tag === 'button').length, 0)
  invalidate(); await read()
  requests[1].finish({ records: [{
    sequence: 1, changedBy: 'human', changedAt: '2026-09-19T01:00:00.000Z', key: 'work:2b847a97-437e-5ca3-aabf-85522c8a29c4', revision: 1,
    definition: 'Current assignment',
    origin: 'human', title: 'Current assignment', manager: 'web:one', assignee: 'web:one', assignmentRevision: 1, status: 'pending', dependencies: [], authority: { manager: 'web:one', executor: 'web:one', active: true }, history: [],
  }], effects: [] }); await settle()
  assert.match(view.text(), /Current assignment/)
  await view.button().click(); assert.deepEqual(opened, ['work:2b847a97-437e-5ca3-aabf-85522c8a29c4'])
  invalidate(); await read()
  requests[2].finish({}, 503); await settle()
  assert.match(view.text(), /Task status unavailable/)
  invalidate(); await read()
  view.state.active = false; await settle()
  assert.equal(requests[3].signal.aborted, true)
  view.state.revision = 4; await settle(); await read()
  assert.equal(requests.length, 4)
})

function mount(t: TestContext, filename: string, props: Record<string, unknown>, pool?: unknown, start?: Vue.Ref<ConversationStartState>) {
  const popover = defineComponent({
    emits: ['opened'],
    setup: (_, { emit, slots }) => () => h('div', [
      filename === 'SessionHeading.vue' ? h('button', { onClick: () => emit('opened') }, slots.trigger?.()) : slots.trigger?.(),
      slots.default?.({ triggerProps: {} }),
    ]),
  })
  function load(filename: string): Component {
    const url = new URL(`./components/${filename}`, import.meta.url)
    const { descriptor } = parse(readFileSync(url, 'utf8'))
    const source = compileScript(descriptor, { id: filename, inlineTemplate: true }).content
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
    const module = { exports: {} as { default: Component } }
    const require = createRequire(url)
    new Function('require', 'module', 'exports', outputText)(
      (id: string) => {
        if (id === 'vue' && ['ProjectGroup.vue', 'FoldersSidebar.vue'].includes(filename)) {
          return { ...Vue, onMounted() {}, onActivated() {}, onUnmounted() {} }
        }
        if (id === './FoldersSidebar.vue' || id === './CopyableId.vue') return { default: load(id.slice(2)) }
        return id.endsWith('.vue') ? { default: popover } : require(id)
      }, module, module.exports,
    )
    return module.exports.default
  }
  const component = load(filename)
  const renderer = createRenderer<ElementNode, ElementNode>({
    createElement: element, createText: text => element('#text', text), createComment: text => element('#comment', text),
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      if (index === -1) parent.children.push(node)
      else parent.children.splice(index, 0, node)
    },
    remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) },
    setText: (node, text) => { node.text = text },
    setElementText: (node, text) => { node.text = text; node.children = [] },
    patchProp: (node, key, _previous, value) => { node.props[key] = value },
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    querySelector: () => element('body'),
  })
  const root = element('root')
  const state = reactive(props)
  const app = renderer.createApp(defineComponent({ setup: () => () => h(component, state) }))
  app.component('RouterLink', defineComponent({ setup: (_, { slots }) => () => h('a', slots.default?.()) }))
  app.use(createResourceStores())
  if (start) app.provide(conversationStartKey, start)
  if (pool) app.provide(Symbol.for('shadow.live-client-pool'), pool)
  app.mount(root)
  t.after(() => app.unmount())
  const nodes = (): ElementNode[] => {
    const visit = (node: ElementNode): ElementNode[] => [node, ...node.children.flatMap(visit)]
    return visit(root)
  }
  return { state, nodes, unmount: () => app.unmount(),
    text: () => nodes().filter(node => node.tag !== '#comment').map(node => node.text).join(' '),
    button: () => {
      const button = nodes().find(node => node.tag === 'button')!
      return { props: button.props, click: () => (button.props.onClick as () => Promise<void>)() }
    },
  }
}

test('rendered heading separates Session identity from legacy work definitions', async t => {
  const view = mount(t, 'SessionHeading.vue', { apiBase: 'http://fixture/projects/a/', sessionId: 'web:chat-admin',
    name: 'Old name', projectName: 'Alpha', physicalId: null, revision: 0, active: false })
  assert.match(view.text(), /Alpha \/ Old name/)
  assert.doesNotMatch(view.text(), /independent conversations/)
  view.state.sessionId = 'web:chat-topic'
  view.state.name = 'Release discussion'
  view.state.topic = { title: 'Desktop release', goal: 'Ship installer', scope: 'Windows only', nonGoals: 'Linux' }
  await nextTick()
  assert.match(view.text(), /Alpha \/ Release discussion/)
  assert.doesNotMatch(view.text(), /Ship installer|Windows only|Out of scope/)
})

test('heading renders pushed details, loads omitted details on open, and scopes snapshots', async t => {
  const scope = { apiBase: 'http://fixture/projects/a', sessionId: 'web:one' }
  const start = Vue.shallowRef<ConversationStartState>({ ...scope, phase: 'pending' })
  const details = { sessionId: scope.sessionId, name: 'Pushed heading', workdir: { kind: 'local' as const, displayPath: '/fixture/pushed' },
    usage: null, usageScope: 'session' as const, context: { usedTokens: 10, windowTokens: 100 } }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ...details, name: 'HTTP heading' }))
  const view = mount(t, 'SessionHeading.vue', { ...scope, name: 'Catalog heading', physicalId: null, revision: 0, active: true }, undefined, start)
  await settle()
  assert.equal(fetch.mock.callCount(), 0)
  assert.match(view.text(), /Catalog heading/)
  start.value = { ...scope, phase: 'socket', data: { details } }
  await settle()
  assert.match(view.text(), /Pushed heading/)
  assert.match(view.text(), /pushed/)
  start.value = { ...scope, phase: 'socket', data: { details: { ...details, name: 'Updated heading' } } }
  view.state.revision = 1
  await settle()
  assert.match(view.text(), /Updated heading/)
  assert.equal(fetch.mock.callCount(), 0)
  start.value = { ...scope, phase: 'socket', data: {} }
  await settle()
  assert.equal(fetch.mock.callCount(), 0)
  await view.button().click(); await settle()
  assert.match(view.text(), /HTTP heading/)
  assert.equal(fetch.mock.callCount(), 1)
  view.state.sessionId = 'web:other'
  await settle()
  assert.doesNotMatch(view.text(), /HTTP heading|Updated heading/)
  assert.equal(fetch.mock.callCount(), 1)
})

test('Work chip uses pushed records and opens the original Work panel; HTTP only on legacy fallback', async t => {
  const scope = { apiBase: 'http://fixture/projects/a', sessionId: 'web:one' }
  const start = Vue.shallowRef<ConversationStartState>({ ...scope, phase: 'pending' })
  const key = 'work:2b847a97-437e-5ca3-aabf-85522c8a29c4'
  const work = parseWorkView({ records: [{ sequence: 1, changedBy: 'human', changedAt: '2026-09-19T01:00:00.000Z', key, revision: 1,
    definition: 'Pushed assignment', origin: 'human', title: 'Pushed assignment', manager: scope.sessionId, assignee: scope.sessionId,
    assignmentRevision: 1, status: 'pending', dependencies: [], authority: { manager: scope.sessionId, executor: scope.sessionId, active: true }, history: [] }], effects: [] })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(work))
  const pool = { client: () => ({ subscribe: () => ({ ready: async () => {}, close() {} }) }) }
  const opened: string[] = []
  const view = mount(t, 'SessionWorkStatus.vue', { ...scope, active: true, revision: 0, onOpen: (key: string) => opened.push(key) }, pool, start)
  await settle()
  assert.equal(fetch.mock.callCount(), 0)
  start.value = { ...scope, phase: 'socket', data: { work } }
  await settle()
  assert.match(view.text(), /Pushed assignment/)
  await view.button().click()
  assert.deepEqual(opened, [key])
  start.value = { ...scope, phase: 'socket', data: { work: { records: [], effects: [] } } }
  await settle()
  assert.doesNotMatch(view.text(), /Pushed assignment/)
  assert.equal(fetch.mock.callCount(), 0)
  start.value = { ...scope, phase: 'http' }
  await new Promise(resolve => setTimeout(resolve, 70)); await settle()
  assert.equal(fetch.mock.callCount(), 1)
  assert.match(view.text(), /Pushed assignment/)
})

test('web session exposure is project scoped, copies the LAN address, and refreshes after agent turns', async t => {
  const scope = { apiBase: 'http://fixture/projects/a', sessionId: 'web:one' }
  const start = Vue.shallowRef<ConversationStartState>({ ...scope, phase: 'pending' })
  const requests: Array<{ url: string; init: RequestInit; finish: (data: unknown) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ url: String(url), init, finish: data => resolve(Response.json(data)) })
  }))
  const view = mount(t, 'SessionHeading.vue', { ...scope, name: 'Chat', physicalId: null, revision: 0, turnRevision: 0, active: true }, undefined, start)
  const toggle = () => view.nodes().find(node => node.props.role === 'switch')!
  const click = () => (toggle().props.onClick as () => void)()
  assert.equal(requests[0].url, 'http://fixture/projects/a/api/session-expose?sessionId=web%3Aone')
  requests[0].finish({ exposed: false }); await settle()
  assert.equal(toggle().props['aria-checked'], false)
  click(); await settle()
  assert.equal(toggle().props.disabled, true)
  assert.equal(requests[1].url, 'http://fixture/projects/a/api/session-expose')
  assert.equal(requests[1].init.method, 'PUT')
  assert.deepEqual(JSON.parse(String(requests[1].init.body)), { sessionId: scope.sessionId, exposed: true })
  const address = 'shadow:192.168.1.2:1410/sessions/one'
  const path = 'v:shadows/local/sessions/one'
  requests[1].finish({ exposed: true, address, path }); await settle()
  assert.equal(toggle().props['aria-checked'], true)
  assert.ok(view.nodes().some(node => String(node.props.class).includes('i-lucide-network')))
  assert.ok(view.text().includes(address) && !view.text().includes(path))
  const copied: string[] = []
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => copied.push(value) } })
  t.after(() => Reflect.deleteProperty(navigator, 'clipboard'))
  const copy = view.nodes().find(node => node.props['aria-label'] === 'Copy LAN address')!
  await (copy.props.onClick as () => Promise<void>)()
  assert.deepEqual(copied, [address])
  view.state.turnRevision = 1; await settle()
  requests[2].finish({ exposed: true, path }); await settle()
  assert.match(view.text(), /Local path only/)
  assert.ok(view.text().includes(path) && !view.text().includes(address))
  click(); await settle()
  assert.deepEqual(JSON.parse(String(requests[3].init.body)), { sessionId: scope.sessionId, exposed: false })
  view.state.turnRevision = 2; await settle()
  assert.equal(requests.length, 4)
  requests[3].finish({ exposed: false }); await settle()
  assert.ok(!view.nodes().some(node => String(node.props.class).includes('i-lucide-network')))
  requests[4].finish({ exposed: 'false' }); await settle()
  assert.match(view.text(), /Could not confirm LAN visibility/)
  const retry = view.nodes().find(node => node.tag === 'button' && node.text === 'Retry')!
  ;(retry.props.onClick as () => void)()
  view.state.active = false; await settle()
  assert.equal(requests[5].init.signal?.aborted, true)
  view.state.sessionId = 'cron:one'; view.state.active = true; await settle()
  requests[5].finish({ exposed: true, address }); await settle()
  assert.equal(toggle(), undefined)
  assert.ok(!view.text().includes(address))
  assert.ok(!requests.slice(6).some(request => request.url.includes('session-expose')))
})

test('deferred socket usage loads only inside the popover and never replaces pushed identity', async t => {
  const scope = { apiBase: 'http://fixture/projects/a', sessionId: 'web:one' }
  const heading = { sessionId: scope.sessionId, name: 'Pushed heading', workdir: { kind: 'local' as const, displayPath: '/fixture/pushed' },
    usage: null, usageDeferred: true as const, usageScope: 'session' as const, context: { usedTokens: 10, windowTokens: 100 } }
  const start = Vue.shallowRef<ConversationStartState>({ ...scope, phase: 'socket', data: { details: heading } })
  const requests: Array<{ signal: AbortSignal; respond: (n: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => new Promise<Response>(resolve => {
    assert.equal(String(url), 'http://fixture/projects/a/api/sessions/web%3Aone/details')
    requests.push({ signal: init.signal!, respond: n => resolve(Response.json({ ...heading, name: 'Stale heading',
      usageDeferred: undefined, usage: { promptTokens: n, completionTokens: 1, totalTokens: n + 1 } })) })
  }))
  const view = mount(t, 'SessionHeading.vue', { ...scope, name: 'Catalog', physicalId: null, revision: 0, active: true }, undefined, start)
  await settle()
  assert.match(view.text(), /Pushed heading/)
  assert.equal(requests.length, 0)
  await view.button().click(); await settle()
  requests[0].respond(456); await settle()
  assert.match(view.text(), /456\s+input/)
  assert.doesNotMatch(view.text(), /Stale heading/)
  start.value = { ...scope, phase: 'socket', data: { details: { ...heading, name: 'Updated heading' } } }
  await settle()
  assert.equal(requests.length, 2)
  assert.doesNotMatch(view.text(), /456\s+input/)
  for (const name of ['Revision A', 'Revision B']) {
    start.value = { ...scope, phase: 'socket', data: { details: { ...heading, name } } }
    await settle()
  }
  assert.equal(requests.length, 2, 'a burst must not starve the pending aggregate')
  assert.equal(requests[1].signal.aborted, false)
  requests[1].respond(555); await settle()
  assert.equal(requests.length, 3, 'one trailing refresh for the burst')
  assert.match(view.text(), /Revision B/)
  view.state.sessionId = 'web:two'; await settle()
  assert.ok(requests[2].signal.aborted)
  requests[2].respond(777); await settle()
  assert.doesNotMatch(view.text(), /777\s+input|Updated heading/)
})

test('HTTP fallback upgrades an unfinished heading read when the user opens details', async t => {
  const scope = { apiBase: 'http://fixture/projects/a', sessionId: 'web:one' }
  const heading = { sessionId: scope.sessionId, name: 'Current', workdir: { kind: 'local', displayPath: '/fixture' },
    usage: null, usageDeferred: true, usageScope: 'session', context: { usedTokens: null, windowTokens: 100 } }
  const requests: Array<{ url: string; signal: AbortSignal; resolve: (response: Response) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => new Promise<Response>(resolve => {
    requests.push({ url: String(url), signal: init.signal!, resolve })
  }))
  const view = mount(t, 'SessionHeading.vue', { ...scope, name: 'Catalog', physicalId: 'old-1', revision: 0, active: true })
  await settle()
  assert.match(requests[0].url, /details\?physicalId=old-1&view=heading$/)
  await view.button().click(); await settle()
  assert.ok(requests[0].signal.aborted)
  assert.match(requests[1].url, /details\?physicalId=old-1$/)
  requests[1].resolve(Response.json({ ...heading, usageDeferred: undefined, usage: { promptTokens: 456, completionTokens: 1, totalTokens: 457 } }))
  await settle()
  requests[0].resolve(Response.json({ ...heading, name: 'Stale' }))
  await settle()
  assert.match(view.text(), /456\s+input/)
  assert.doesNotMatch(view.text(), /Stale/)
})
