import assert from 'node:assert/strict'
import test from 'node:test'
import { h, type VNode } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { createStreamingMarkdown } from './streaming-markdown.ts'

const html = (nodes: VNode[]) => renderToString(h('div', nodes))

test('stable paragraphs retain identity while the live tail becomes a table or formatting closes', async () => {
  const render = createStreamingMarkdown()
  const prefix = '# Title\n\n**完成** `a`\n\n'
  const first = render(prefix + 'A | B')
  const table = render(prefix + 'A | B\n:- | -:\n1 | **two')
  assert.equal(first[0], table[0])
  assert.equal(first[1], table[1])
  assert.match(await html(table), /<table>.*<td align="right">\*\*two<\/td>/)
  assert.match(await html(render(prefix + 'A | B\n:- | -:\n1 | **two**')), /<strong>two<\/strong>/)
  assert.equal(await html(render('new')), '<div><p>new</p></div>')
  assert.equal(await html(render('')), '<div></div>')
})

test('untrusted markup and answer controls stay inert, including inside quotes, lists and special fences', async () => {
  const output = await html(createStreamingMarkdown()([
    '> <img src="x"> [go](https://example.org) ![image](url) <https://example.org>', '',
    '3. [x] <button>OK</button>', '', 'OPTION:one', 'MEDIA:file', '```mermaid', '<svg></svg>', '```',
    '~~~html', '<script>bad()</script>',
  ].join('\n')))
  assert.match(output, /<blockquote><p>&lt;img/)
  assert.match(output, /<ol start="3"><li>\[x\]/)
  assert.match(output, /OPTION:one<br>MEDIA:file/)
  assert.match(output, /<pre><code>&lt;svg&gt;/)
  assert.match(output, /&lt;script&gt;/)
  assert.doesNotMatch(output, /<(?:a|img|svg|button|input|script|iframe|audio|video)\b|class=|href=/)
})

test('open code reuses text chunks and only a complete matching marker closes it', async () => {
  const render = createStreamingMarkdown()
  const prefix = '\n\n````ts\n' + 'a'.repeat(4095) + '🌿' + 'b'.repeat(5000)
  const first = render(prefix)
  const second = render(prefix + '\n```\nmore')
  const chunk = (nodes: VNode[]) => ((nodes[0].children as VNode[])[0].children as VNode[])[0]
  assert.equal(chunk(first), chunk(second))
  assert.equal(chunk(first).children, 'a'.repeat(4095))
  assert.match(await html(second), /🌿b+\n```\nmore<\/code>/)
  const closed = prefix + '\n```\nmore\n`````\n'
  const complete = render(closed)
  const after = render(closed + '# End')
  assert.equal(complete[0], after[0])
  assert.match(await html(after), /more<\/code><\/pre><h1>End<\/h1>/)
})

test('incremental and fresh parses agree through ambiguous partial lines and snapshot changes', async () => {
  const render = createStreamingMarkdown()
  for (const text of ['a\n#not a heading\n\nfoo\n---x', 'a\n```md\n\n## b\n```x\n```\na',
    'a\r\n\r\n- foo\r\n- bar\r\n\r\n> c', 'foo\n\n~~~\n1\n~~~\n\n*hi*']) {
    for (let i = 1; i <= text.length; i++) {
      const value = text.slice(0, i)
      assert.equal(await html(render(value)), await html(createStreamingMarkdown()(value)), JSON.stringify(value))
    }
  }
})
