export type HomeBlock = { type: 'markdown'; text: string } | { type: 'note'; text: string } | { type: 'steps'; steps: string[] } | { type: 'status' }

// Directives are whole lines in authored Home prose, never commands in
// ordinary chat titles, Work descriptions, quotations or fenced code.
export function parseHomeMarkdown(source: string): HomeBlock[] | undefined {
  const result: HomeBlock[] = []
  let lines: string[] = [], fence = '', stickers = 0
  function flush() {
    const text = lines.join('\n').trimEnd()
    if (text.trim()) result.push({ type: 'markdown', text })
    lines = []
  }
  for (const line of source.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence || marker) {
      if (!fence) fence = marker!
      else if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
      lines.push(line)
      continue
    }
    const note = /^::note\[(.{1,240})\]\s*$/.exec(line)?.[1]?.trim()
    const steps = /^::steps\[(.{1,324})\]\s*$/.exec(line)?.[1]?.split('|').map(s => s.trim())
    let block: HomeBlock | undefined
    if (note) block = { type:'note', text:note }
    else if (steps && steps.length >= 2 && steps.length <= 4 && steps.every(s => s && s.length <= 80)) block = { type:'steps', steps }
    else if (line.trimEnd() === '::status') block = { type:'status' }
    if (!block) {
      if (/^::(?:note|steps|status)/.test(line)) return
      lines.push(line)
      continue
    }
    if (stickers >= 4) return
    flush()
    result.push(block)
    stickers++
  }
  flush()
  return result
}
