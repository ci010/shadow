import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createRenderer, defineComponent, h, nextTick, reactive, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'

interface ElementNode {
  tag: string
  text: string
  props: Record<string, unknown>
  children: ElementNode[]
  style: Record<string, string>
  parent?: ElementNode
}
const element = (tag: string, text = ''): ElementNode => ({ tag, text, props: {}, children: [], style: {} })

test('shared session item renders truthful metadata and updates project context', async t => {
  const session = { sessionId: 'web:one', label: 'Fallback', title: 'Human title', folderId: 'folder-a', lastActivityAt: '2026-11-04T01:00:00Z' }
  const title = mount(t, 'SessionListItem.vue', { session, part: 'title' })
  assert.match(title.text(), /Human title/)
  title.state.session = { ...session, title: undefined }; await nextTick()
  assert.match(title.text(), /Fallback/)
  const view = mount(t, 'SessionListItem.vue', { session, part: 'metadata', projectLabel: 'Alpha', metadata: { folder: 'shadow', folderTone: 2, time: '2m', absoluteTime: 'absolute' } })
  assert.match(view.text(), /Alpha.*shadow.*2m/)
  assert.equal(view.nodes().find(node => node.tag === 'time')?.props.datetime, session.lastActivityAt)
  assert.equal(view.nodes().find(node => node.props['data-folder-tone'] === 2)?.text, 'shadow')
  view.state.projectLabel = undefined; await nextTick()
  assert.doesNotMatch(view.text(), /Alpha/)
  assert.match(view.text(), /shadow.*2m/)
  view.state.session = { ...session, folderId: undefined }
  view.state.metadata = { folder: '', time: '2m', absoluteTime: 'absolute' }
  await nextTick()
  assert.equal(view.nodes().some(node => String(node.props.class).includes('session-folder-chip')), false)
  assert.match(view.text(), /2m/)
  view.state.session = { ...session, teamParentSessionId: 'web:chat-root', focus: 'Checking tests' }
  await nextTick()
  assert.match(view.text(), /Checking tests.*2m/)
})

test('shared icon honors completion, foreground, background and delegated live facts', async t => {
  const view = mount(t, 'SessionListItem.vue', { session: { sessionId: 'web:one', label: 'One', completed: true }, part: 'icon' })
  const has = (value: string) => view.nodes().some(node => String(node.props.class).includes(value))
  assert.ok(has('i-lucide-circle-check'))
  view.state.stage = 'waiting'; await nextTick()
  assert.ok(has('i-lucide-message-circle-question'))
  view.state.stage = undefined
  view.state.session = { sessionId: 'web:one', label: 'One', hasBackgroundTasks: true }; await nextTick()
  assert.ok(has('i-lucide-terminal'))
  view.state.subagents = { running: 1, waiting: 0, pending: 0 }; await nextTick()
  assert.ok(has('i-lucide-git-branch'))
  view.state.subagents = { running: 0, waiting: 1, pending: 0 }; await nextTick()
  assert.ok(has('i-lucide-git-branch'))
  assert.ok(!has('i-lucide-message-circle-question'), 'a child waiting for its parent is not waiting for the human')
  assert.match(String(view.nodes().find(node => node.props.role === 'img')?.props['aria-label']), /1 subagent waiting/)
  view.state.stage = 'waiting'; await nextTick()
  assert.ok(has('i-lucide-message-circle-question'), 'a foreground question still asks for the human even if a child is also waiting')
  view.state.stage = 'llm'; await nextTick()
  assert.ok(has('i-lucide-brain'))
  assert.ok(!has('i-lucide-message-circle-question'))
})

test('conversation tabs and sidebar share stage projection and the same reactive icon renderer', async t => {
  const { conversationIconStage } = await import('./session-activity.ts')
  const { sidebarSessionIconStage } = await import('./folders-sidebar.ts')
  assert.equal(sidebarSessionIconStage, conversationIconStage)
  const view = mount(t, 'SessionActivity.vue', { stage: conversationIconStage('idle', true), compact: true, iconOnly: true, statusIcons: true })
  for (const [stage, icon] of [
    ['completed', 'circle-check'], ['llm', 'brain'], ['tool', 'wrench'],
    ['waiting', 'message-circle-question'], ['waiting-for-call', 'git-branch'],
    ['pending', 'clock'], ['failed', 'circle-alert'], ['cancelled', 'circle-slash'],
    ['inactive', 'moon'], ['unknown', 'circle-help'],
  ]) {
    view.state.stage = stage; await nextTick()
    assert.ok(view.nodes().some(node => String(node.props.class).includes(`i-lucide-${icon}`)), stage)
    assert.ok(view.nodes().some(node => node.props.role === 'img' && node.props['aria-label']), `${stage} accessible state`)
  }
  view.state.stage = conversationIconStage('idle', false); await nextTick()
  assert.ok(view.nodes().some(node => String(node.props.class).includes('i-lucide-moon')))
  // Both editor groups and standalone document tabs render the shared component;
  // only the primary conversation descriptor carries activity metadata.
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  assert.match(source('./components/EditorGroupHost.vue'), /SessionActivity v-if="editor.activity" v-bind="editor.activity" compact icon-only status-icons/)
  const workbench = source('./components/files/FileWorkbench.vue')
  assert.match(workbench, /SessionActivity v-if="primaryActivity" v-bind="primaryActivity" compact icon-only status-icons/)
  assert.match(workbench, /key === '' && props.primaryActivity \? \{ activity: props.primaryActivity \}/)
  assert.match(source('./components/ChatTab.vue'), /:primary-activity="conversationTabActivity"/)
})

test('sidebar toggles a team independently of selection, rolls up hidden activity and reveals external selection', async t => {
  const collapsed = reactive(new Set<string>())
  const root = { sessionId: 'web:chat-root', label: 'Root', depth: 0, isDirectChat: true }
  const member = { ...root, sessionId: 'web:chat-member', label: 'Member', depth: 1, teamParentSessionId: root.sessionId }
  const selected: string[] = []
  const view = mount(t, 'FolderSessionList.vue', {
    sessions: [root, member], activeSessionId: root.sessionId, collapsed,
    stages: { [member.sessionId]: 'waiting' }, allowDelete: false,
    onToggle: (id: string) => collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id),
    onSelect: (id: string) => selected.push(id),
  })
  const buttons = (name: string) => view.nodes().filter(node => node.tag === 'button' && String(node.props.class).includes(name))
  const toggle = () => buttons('lineage-toggle')[0]!
  assert.equal(toggle().props['aria-expanded'], true)
  assert.equal(buttons('session-select').length, 2)
  ;(toggle().props.onClick as () => void)()
  await nextTick()
  assert.equal(toggle().props['aria-expanded'], false)
  assert.deepEqual(selected, [])
  assert.equal(buttons('session-select').length, 1)
  assert.match(String(buttons('session-select')[0]!.props['aria-label']), /Needs reply/)
  view.state.activeSessionId = member.sessionId
  await nextTick()
  const button = buttons('session-select')[1]!
  assert.equal(button.props['aria-current'], 'page')
  ;(button.props.onClick as (event: unknown) => void)({ stopPropagation() {} })
  assert.deepEqual(selected, [member.sessionId])
})

function mount(t: TestContext, filename: string, props: Record<string, unknown>) {
  const popover = defineComponent({
    setup: (_, { slots }) => () => h('div', [slots.trigger?.(), slots.default?.({ triggerProps: {}, close() {} })]),
  })
  function load(filename: string): Component {
    const url = new URL(`./components/${filename}`, import.meta.url)
    const { descriptor } = parse(readFileSync(url, 'utf8'), { filename })
    const source = compileScript(descriptor, { id: filename, inlineTemplate: true }).content
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
    const module = { exports: {} as { default: Component } }
    const require = createRequire(url)
    new Function('require', 'module', 'exports', outputText)(
      (id: string) => {
        if (id === 'vue') return { ...require(id), TransitionGroup: popover }
        if (['./WorkingWave.vue', './HoverInfo.vue', './CopyableId.vue', './FocusEditButton.vue'].includes(id)) return { default: popover }
        return id.endsWith('.vue') ? { default: load(id.slice(2)) } : require(id)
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

