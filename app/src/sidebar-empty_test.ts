import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { createSSRApp, defineComponent, type Component } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'

const url = new URL('./components/FoldersSidebar.vue', import.meta.url)
const { descriptor } = parse(readFileSync(url, 'utf8'))
const compiled = compileScript(descriptor, { id: 'folders-sidebar', inlineTemplate: true })
const { outputText } = ts.transpileModule(compiled.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const module = { exports: {} as { default: Component } }
const require = createRequire(url)
const slot = defineComponent({ inheritAttrs: false, setup: (_props, { slots }) => () => slots.default?.({ triggerProps: {} }) })
// Legacy grouping preferences must not restore the removed view.
new Function('require', 'module', 'exports', 'window', outputText)(
  (id: string) => id.endsWith('.vue') ? { default: slot } : require(id), module, module.exports,
  { localStorage: { getItem: () => JSON.stringify({ folderGrouped: true }) } },
)

const render = (props: Record<string, unknown> = {}) => renderToString(createSSRApp(module.exports.default, {
  apiBase: 'http://fixture/projects/example',
  grouped: true,
  projectName: 'Example',
  sessions: [],
  activeSessionId: '',
  collapsed: new Set(),
  stages: {},
  sessionsLoading: false,
  sessionsError: '',
  ...props,
}).use(createResourceStores()))

test('empty project sidebar keeps its creation menu without duplicate chat actions or empty hints', async () => {
  const html = await render()
  assert.match(html, /Example/)
  assert.match(html, /aria-label="New work in Example"/)
  assert.doesNotMatch(html, /No conversations yet|No unassociated conversations|Open a folder to keep/)
  assert.match(html, /class="legacy-chats"/)
  assert.doesNotMatch(html, /Chats<\/h3>|Group chats by folder|Show unified chats/)
  assert.match(html, /aria-label="New work in Example"[^>]*aria-haspopup="menu"/)
  assert.doesNotMatch(html, /aria-label="New chat in Example"|chat-add/)
  assert.match(html, /i-lucide-plus/)
  assert.doesNotMatch(html, /class="folder-conversations"/)
})

test('sidebar still announces loading and exposes actionable conversation errors', async () => {
  const loading = await render({ sessionsLoading: true })
  assert.match(loading, /Loading conversations/)
  assert.match(loading, /role="status"/)
  const failed = await render({ sessionsError: 'Synthetic session service unavailable' })
  assert.match(failed, /Synthetic session service unavailable/)
  assert.match(failed, /role="alert"/)
  assert.match(failed, /Retry conversations/)
})

test('standalone empty sidebar keeps its folder menu without a group heading', async () => {
  const html = await render({ grouped: false, projectName: undefined })
  assert.match(html, /aria-label="Add folder"/)
  assert.doesNotMatch(html, /Chats<\/h3>|Group chats by folder|Show unified chats/)
})
