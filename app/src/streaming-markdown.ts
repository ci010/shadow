import { MarkdownExit, type PluginSimple } from 'markdown-exit'
import cjkFriendly from 'markdown-it-cjk-friendly'
import { createTextVNode, h, type VNode } from 'vue'

// No answer transforms, HTML, resources, math, task controls or highlighters.
// Only the parser is shared; each preview owns its incremental state.
const md = new MarkdownExit({ html: false, linkify: false, breaks: true })
md.use(cjkFriendly as unknown as PluginSimple)
md.disable(['link', 'image', 'reference', 'autolink'])
type Token = ReturnType<typeof md.parse>[number]
const tags = new Set(['p', 'blockquote', 'ul', 'ol', 'li', 'strong', 'em', 's',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td'])

function codeBlock(children: string | VNode[]) {
  return h('pre', [h('code', children)])
}

// Never pass through renderer HTML, arbitrary tag names, attributes or code info.
function nodes(tokens: Token[]): VNode[] {
  const root: VNode[] = []
  let children = root
  const stack: VNode[][] = []
  for (const token of tokens) {
    if (token.hidden) continue
    if (token.nesting && tags.has(token.tag)) {
      if (token.nesting === -1) {
        children = stack.pop()!
        continue
      }
      const props: { start?: number; align?: string } = {}
      if (token.tag === 'ol' && token.attrGet('start')) props.start = Number(token.attrGet('start'))
      if (token.tag === 'td' || token.tag === 'th') {
        const align = token.attrGet('style')?.match(/^text-align:(left|right|center)$/)?.[1]
        if (align) props.align = align
      }
      const inner: VNode[] = []
      children.push(h(token.tag, props, inner))
      stack.push(children)
      children = inner
    } else if (token.type === 'inline') {
      for (const node of nodes(token.children ?? [])) children.push(node)
    } else if (token.type === 'softbreak' || token.type === 'hardbreak') children.push(h('br'))
    else if (token.type === 'hr') children.push(h('hr'))
    else if (token.type === 'code_inline') children.push(h('code', token.content))
    else if (token.type === 'fence' || token.type === 'code_block') children.push(codeBlock(token.content.replace(/\n$/, '')))
    else if (token.content) children.push(createTextVNode(token.content))
  }
  return root
}

// Keep full text nodes intact as code grows, including very long single lines.
function openFence(marker: string, start: number) {
  let line = start
  let scanned = start
  let offset = start
  const chunks: VNode[] = []
  return (text: string) => {
    if (text.includes('\r', scanned)) return // Let the parser normalize line endings.
    while (scanned < text.length) {
      const newline = text.indexOf('\n', scanned)
      const end = newline < 0 ? text.length : newline
      const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(text.slice(line, end))
      if (match?.[1].startsWith(marker)) return // Reparse once on closure, including any following blocks.
      scanned = newline < 0 ? end : newline + 1
      if (newline >= 0) line = scanned
    }
    const end = text.endsWith('\n') ? text.length - 1 : text.length
    while (end - offset > 4096) {
      let next = offset + 4096
      if (/[\uD800-\uDBFF]/.test(text[next - 1])) next--
      chunks.push(createTextVNode(text.slice(offset, next)))
      offset = next
    }
    return codeBlock([...chunks, createTextVNode(text.slice(offset, end))])
  }
}

export function createStreamingMarkdown() {
  let previous = ''
  let stable: VNode[] = []
  let offset = 0
  let fence: ReturnType<typeof openFence> | undefined
  return (text: string): VNode[] => {
    if (!text.startsWith(previous)) {
      stable = []
      offset = 0
      fence = undefined
    }
    previous = text
    if (fence) {
      const code = fence(text)
      if (code) return [...stable, code]
      fence = undefined
    }

    const tail = text.slice(offset)
    const tokens = md.parse(tail, {})
    const lines = [0]
    for (const match of tail.matchAll(/\r\n?|\n/g)) lines.push(match.index + match[0].length)
    // A partial last line (e.g. `---` or `#`) can still merge back into
    // the preceding paragraph. Keep that neighbour mutable until newline.
    let cut = 0
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token.level !== 0 || !token.map) continue
      const line = token.map[0]
      if (line + 1 < lines.length || tokens[i - 1]?.type === 'fence' ||
        (line && !tail.slice(lines[line - 1], lines[line]).trim())) cut = i
    }
    if (cut) {
      stable = stable.concat(nodes(tokens.slice(0, cut)))
      offset += lines[tokens[cut].map![0]]
    }
    const last = tokens[cut]
    if (last?.type === 'fence' && last.map && cut === tokens.length - 1) {
      const start = lines[last.map[0]]
      const body = lines[last.map[0] + 1]
      // Indented/nested fences require the parser's indentation handling.
      if (body !== undefined && tail.startsWith(last.markup, start) && !tail.includes('\r')) {
        const scan = openFence(last.markup, text.length - tail.length + body)
        const code = scan(text)
        if (code) {
          fence = scan
          return [...stable, code]
        }
        if (text.endsWith('\n')) {
          stable.push(...nodes([last]))
          offset = text.length
          return stable.slice()
        }
      }
    }
    return stable.concat(nodes(tokens.slice(cut)))
  }
}
