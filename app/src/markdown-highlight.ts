import { shallowRef } from 'vue'
import type { MarkedExtension } from 'marked'
import type { HighlighterCore } from 'shiki/core'
import { fenceLanguage, prepareFenceHighlighter } from './file-highlighting.ts'

export const MAX_CODE = 20_000
const pending = new Map<string, Promise<void>>()
const ready = new Map<string, import('vue').ShallowRef<boolean>>()
const cache = new Map<string, string>()
let highlighter: HighlighterCore | undefined
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

function languageReady(language: string) {
  let state = ready.get(language)
  if (!state) ready.set(language, state = shallowRef(false))
  return state
}

// Non-component synchronous consumers subscribe only to grammars they actually need.
export async function prepareMarkdownLanguage(label: string): Promise<void> {
  const language = fenceLanguage(label)
  if (!language) return
  let loading = pending.get(language)
  if (!loading) {
    loading = prepareFenceHighlighter(language).then(engine => {
      highlighter = engine
      languageReady(language).value = true
    }).catch(() => { /* Keep plain text on chunk failure; don't retry each stream token. */ })
    pending.set(language, loading)
  }
  return loading
}

// Scope only the synchronous render callback, including its existing sanitizer.
// Direct calls (file previews, HTML export, etc.) keep their synchronous behavior.
let deferred = false
export function renderWithPlainFences(render: (text: string) => string, text: string): string {
  const previous = deferred
  deferred = true
  try { return render(text) } finally { deferred = previous }
}

export interface FenceToken { text: string; classes: string }
const colorClass = (prefix: string, color = '') => /^#[\da-f]{6}$/i.test(color) ? ` ${prefix}-${color.slice(1).toLowerCase()}` : ''

export function fenceTokens(engine: HighlighterCore, language: string, text: string): FenceToken[] {
  const lines = engine.codeToTokensWithThemes(text, { lang: language, tokenizeMaxLineLength: 2000, tokenizeTimeLimit: 50, themes: { light: 'github-light', dark: 'github-dark' } })
  const result: FenceToken[] = []
  for (const line of lines) {
    for (const token of line) {
      const classes = (colorClass('sl', token.variants.light.color) + colorClass('sd', token.variants.dark.color)).trim()
      const last = result.at(-1)
      if (last && last.classes === classes) last.text += token.content
      else result.push({ text: token.content, classes })
    }
    result.push({ text: '\n', classes: '' })
  }
  if (result.map(token => token.text).join('') !== text + '\n') throw Error('Fence text mismatch')
  return result
}

export function highlightMarkdownCode(text: string, lang?: string): string {
  const label = lang?.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  const language = fenceLanguage(label)
  const plain = (marker = '') => `<pre><code${label ? ` class="language-${escape(label)}"` : ''}${marker}>${escape(text)}\n</code></pre>\n`
  if (!language || !text || text.length > MAX_CODE) return plain()
  if (deferred) return plain(` data-fence="${language}"`)
  if (!languageReady(language).value || !highlighter) {
    void prepareMarkdownLanguage(language)
    return plain()
  }
  const key = `${label}\0${text}`
  const cached = cache.get(key)
  if (cached) return cached
  try {
    const body = fenceTokens(highlighter, language, text).map(token => token.classes ? `<span class="${token.classes}">${escape(token.text)}</span>` : escape(token.text)).join('')
    const html = `<pre class="shiki"><code class="language-${escape(label)}">${body}</code></pre>\n`
    if (cache.size >= 64) cache.delete(cache.keys().next().value!)
    cache.set(key, html)
    return html
  } catch { return plain() }
}

// Retained for source-provenance Marked callers.
export function markdownHighlight(): MarkedExtension {
  return { renderer: { code: ({ text, lang }) => highlightMarkdownCode(text, lang) } }
}
