import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { createSSRApp, type Component } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { createGenerationFeed } from './generation-feed.ts'
import { groupToolActivity } from './tool-activity.ts'

function component(name: string): Component {
  const url = new URL(`./components/${name}.vue`, import.meta.url)
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const source = compileScript(descriptor, { id: name, inlineTemplate: true }).content
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const module = { exports: {} as { default: Component } }
  const require = createRequire(url)
  new Function('require', 'module', 'exports', outputText)((id: string) => {
    if (!id.endsWith('.vue')) return require(id)
    return { default: id === './StreamingToolRow.vue' ? component('StreamingToolRow') : () => null }
  }, module, module.exports)
  return module.exports.default
}

test('pending rows stay in one tool group, never counted as executions or rendered outside the live attempt', async () => {
  const group = component('ToolActivityGroup')
  const generationFeed = createGenerationFeed()
  const empty = { end: -1, entries: [], files: 0, incomplete: false }
  const existing = groupToolActivity([{ event: 'tool_call', content: '', toolCall: { name: 'read', arguments: { path: 'first.ts' } } }]).get(0)!
  const render = (batch = existing) => renderToString(createSSRApp(group, { batch, generationFeed, defaultOpen: true, running: true }))
  assert.doesNotMatch(await render(empty), /tool-activity/)
  generationFeed.snapshot({ turnId: 'turn', responseId: 'r', attemptId: 'a', sequence: 1, startedAt: 1,
    text: 'unrelated', summary: 'unrelated', tools: [
      { name: 'write', index: 0, characters: 999, done: false, basename: 'draft.ts', lines: 2, preview: 'x\n<script>' },
      { name: 'exec', index: 1, characters: 999, done: true },
    ] })
  const pending = await render(empty)
  assert.match(pending, /Tool calls/)
  assert.match(pending, /draft\.ts/)
  assert.match(pending, /2 lines/)
  assert.match(pending, /Preparing/)
  assert.match(pending, /Command/)
  assert.match(pending, /Ready/)
  assert.doesNotMatch(pending, /Running|999|unrelated|<script>|<pre/)
  const mixed = await render()
  assert.ok(mixed.includes('first.ts') && mixed.indexOf('first.ts') < mixed.indexOf('draft.ts'))
  assert.match(mixed, /Execution process · 1 tool/)
  generationFeed.clear()
  assert.doesNotMatch(await render(empty), /tool-activity/)
  assert.doesNotMatch(await render(), /draft\.ts/)
})

test('remounted tool groups restore manual disclosure preferences after a prepend shifts source indices', async () => {
  const group = component('ToolActivityGroup')
  const disclosure = { manualOpen: true, expanded: new Set([0]), closedResults: new Set([0]) }
  for (const anchor of [0, 40]) {
    const batch = groupToolActivity([
      ...Array.from({ length: anchor }, () => ({ role: 'user', content: 'old' })),
      { event: 'tool_call', toolCallId: 'a', content: '', toolCall: { name: 'read', arguments: { path: 'file.ts' } } },
      { event: 'tool_result', toolCallId: 'a', content: 'result' },
    ]).get(anchor)!
    const html = await renderToString(createSSRApp(group, { batch, anchor, disclosure }))
    assert.match(html, /class="tool-group tool-activity"[^>]* open/)
    assert.match(html, /class="tool-entry"[^>]* open/)
    assert.doesNotMatch(html, /class="tool-result"[^>]* open/)
  }
})
