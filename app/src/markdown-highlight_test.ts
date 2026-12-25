import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createMarkdown } from './markdown.ts'
import { computed } from 'vue'
import { prepareMarkdownLanguage, renderWithPlainFences } from './markdown-highlight.ts'

const markdown = createMarkdown({ math: false })
const render = (source: string) => markdown.render(source)

test('plain and unknown fences remain escaped, including diagrams and malicious labels', async () => {
  for (const lang of ['', 'ascii', 'text', 'not-a-language', '"><script>']) {
    const html = render('```' + lang + '\n<script>alert(1)</script>\n```')
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(!html.includes('<script>'))
    assert.ok(!html.includes('class="shiki"'))
  }
  await prepareMarkdownLanguage('not-a-language')
})

test('lazy shared grammars support aliases and dual theme classes without inline styles', async () => {
  await Promise.all([prepareMarkdownLanguage('js'), prepareMarkdownLanguage('typescript')])
  const source = '```js\nconst value = "<script>"\n```'
  const html = render(source)
  assert.ok(html.includes('class="shiki"'))
  assert.match(html, /sl-[a-f\d]{6}/)
  assert.match(html, /sd-[a-f\d]{6}/)
  assert.ok(!html.includes('style='))
  assert.ok(html.includes('&lt;script&gt;'))
  assert.equal(render(source), html)
  assert.ok(render('```typescript\nlet x: number = 1\n```').includes('class="shiki"'))
  assert.ok(!render('```js\n' + 'x'.repeat(20_001) + '\n```').includes('class="shiki"'))
})

test('Markdown fences pair theme-aware surfaces with light and dark syntax palettes', async () => {
  const css = readFileSync(new URL('./markdown-highlight.css', import.meta.url), 'utf8')
  assert.match(css, /pre\.shiki\s*\{[^}]*background: var\(--c-bg-soft\);[^}]*color: var\(--c-text\);/)
  const chat = readFileSync(new URL('./components/ChatTab.vue', import.meta.url), 'utf8')
  assert.match(chat, /\.chat-content :deep\(pre\)\s*\{\s*background: var\(--c-bg-soft\);\s*color: var\(--c-text\);/)
  const typography = readFileSync(new URL('../unocss.config.ts', import.meta.url), 'utf8')
  assert.ok(typography.includes("'pre': { background: 'var(--c-bg-soft)', color: 'var(--c-text)' }"))
  assert.ok(typography.includes("'pre code': { color: 'inherit' }"))
  await prepareMarkdownLanguage('typescript')
  const html = render('```typescript\nprompt: `${roleAgentType.prompt}\n\n# Personal BOT instructions\n${personal.prompt}`\n```')
  for (const [prefix, selector] of [['sl', '.shiki'], ['sd', '.dark .shiki']]) {
    const colors = [...html.matchAll(new RegExp(`\\b${prefix}-([a-f\\d]{6})`, 'g'))].map(match => match[1])
    assert.ok(colors.length > 0)
    for (const color of new Set(colors)) {
      assert.ok(css.includes(`${selector} .${prefix}-${color} { color: #${color}; }`))
    }
  }
})

test('plain component fences never subscribe to grammar loads; standalone renders track only the requested language', async () => {
  const source = '~~~py\nprint("<tag>")\n~~~'
  let plainCalls = 0
  let standaloneCalls = 0
  const plain = computed(() => { plainCalls++; return renderWithPlainFences(render, source) })
  const standalone = computed(() => { standaloneCalls++; return render(source) })
  assert.match(plain.value, /data-fence="python"/)
  assert.doesNotMatch(standalone.value, /shiki|data-fence/)
  await prepareMarkdownLanguage('python')
  assert.match(standalone.value, /class="shiki"/)
  assert.match(plain.value, /&lt;tag&gt;/)
  assert.doesNotMatch(renderWithPlainFences(render, source), /shiki/)
  assert.throws(() => renderWithPlainFences(() => { throw Error('fixture') }, source))
  assert.match(render(source), /class="shiki"/)
  await prepareMarkdownLanguage('json')
  assert.match(standalone.value, /class="shiki"/)
  assert.doesNotMatch(plain.value, /shiki/)
  assert.equal(plainCalls, 1)
  assert.equal(standaloneCalls, 2)
})
