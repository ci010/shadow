import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { createSSRApp, type Component } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { createGenerationFeed } from './generation-feed.ts'

const initial = { turnId: 'turn', responseId: 'response', attemptId: 'a', sequence: 1, startedAt: 1000,
  text: 'Hello', summary: 'First', tools: [{ name: 'write', index: 0, characters: 2, done: false, preview: 'ab' }] }

test('append only contiguous text/summary; replace tool state; recover a gap with a full snapshot', () => {
  const feed = createGenerationFeed()
  feed.snapshot(initial)
  const delta = { event: 'generation', kind: 'delta', preview: { ...initial, sequence: 2, text: '!', summary: ' step',
    tools: [{ name: 'write', index: 0, characters: 4, done: true, preview: 'abcd' }] } }
  feed.event(delta)
  feed.event(delta)
  feed.event({ ...delta, preview: { ...delta.preview, sequence: 4 } })
  feed.event({ ...delta, preview: { ...delta.preview, sequence: 3, attemptId: 'other' } })
  feed.event({ ...delta, preview: { ...delta.preview, sequence: 3, tools: 'invalid' } })
  feed.snapshot(initial)
  assert.deepEqual(feed.current.value, { ...delta.preview, text: 'Hello!', summary: 'First step' })
  feed.event({ event: 'generation', kind: 'snapshot', preview: { ...initial, sequence: 4, text: 'Recovered' } })
  assert.equal(feed.current.value?.text, 'Recovered')
})

test('retry, clear, reconnect reset and subscription changes cannot concatenate attempts', () => {
  const feed = createGenerationFeed()
  feed.snapshot(initial)
  const retry = { ...initial, attemptId: 'b', text: 'Retry' }
  feed.event({ event: 'generation', kind: 'snapshot', preview: retry })
  const clear = { event: 'generation', kind: 'clear', responseId: initial.responseId, attemptId: 'a', sequence: 2 }
  feed.event(clear)
  feed.snapshot(initial)
  assert.deepEqual(feed.current.value, retry)
  feed.event({ ...clear, attemptId: 'b' })
  feed.snapshot(retry)
  assert.equal(feed.current.value, null)
  feed.reset()
  feed.snapshot(initial)
  assert.deepEqual(feed.current.value, initial)
  feed.event({ event: 'generation', kind: 'reset' })
  assert.equal(feed.current.value, null)
})

test('committed clear bridges delivery only; stale frames cannot resurrect accepted text or leak into retry', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const feed = createGenerationFeed()
  const commit = { event: 'generation', kind: 'clear', committed: true, responseId: initial.responseId, attemptId: 'a', sequence: 2 }
  feed.snapshot(initial)
  feed.event(commit)
  assert.deepEqual(feed.current.value, initial)
  feed.acceptResponse(true)
  feed.snapshot(initial)
  assert.equal(feed.current.value?.text, '')
  assert.deepEqual(feed.current.value?.tools, initial.tools)
  const retry = { ...initial, attemptId: 'other' }
  feed.snapshot(retry)
  t.mock.timers.tick(2000)
  assert.deepEqual(feed.current.value, retry)
  feed.event({ ...commit, attemptId: 'other' })
  t.mock.timers.tick(1500)
  assert.equal(feed.current.value, null)
})

function component(file: string): Component {
  const url = new URL(`./components/${file}`, import.meta.url)
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const compiled = compileScript(descriptor, { id: 'generation-preview', inlineTemplate: true })
  const { outputText } = ts.transpileModule(compiled.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const module = { exports: {} as { default: Component } }
  const require = createRequire(url)
  new Function('require', 'module', 'exports', outputText)((id: string) => {
    if (id.endsWith('.vue')) return { default: component(id) }
    if (id === '../markdown-link-hints') return { vMarkdownLinkHints: {} }
    if (id === '../answer-html.ts') return { vAnswerHtml: {} }
    return require(id)
  }, module, module.exports)
  return module.exports.default
}

test('live Vue surface renders inert Markdown, no preview label, tool arguments or actions', async () => {
  const preview = component('GenerationPreview.vue')
  const feed = createGenerationFeed()
  feed.snapshot({ ...initial, text: '## Heading\n\n**bold** [link](https://example.org)\nOPTION:choice\nMEDIA:test\n```\n<img src=x>',
    summary: '<a>summary</a>', tools: [{ ...initial.tools[0], preview: '<script>code</script>' }] })
  const html = await renderToString(createSSRApp(preview, { feed }))
  const summary = await renderToString(createSSRApp(preview, { feed, summary: true }))
  assert.match(summary, /<details/)
  assert.doesNotMatch(summary, /<a>|summary&lt;/)
  assert.match(html, /<h2>Heading<\/h2>/)
  assert.match(html, /<strong>bold<\/strong>/)
  assert.match(html, /&lt;img src=x&gt;/)
  assert.match(html, /OPTION:choice<br>MEDIA:test/)
  assert.doesNotMatch(html, /Live preview|characters|script&gt;code/)
  assert.doesNotMatch(html, /<(?:a|button|img|script|input|video|audio)\b/)
})
