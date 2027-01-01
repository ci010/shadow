import type { SystemPromptSection } from './prompt-contract.ts'

const GROUPS = ['information', 'behavior'] as const
const TITLES = { information: 'Information', behavior: 'Behavior' }

/**
 * Demote Markdown headings inside a V2 group section by one level (`#` → `##`, `##` → `###`, …)
 * when the section uses top-level `#` headings, so `# Information` and `# Behavior` remain the
 * only H1 headings in the assembled prompt. Code fences are preserved verbatim.
 */
function demoteHeadings(markdown: string): string {
  const lines = markdown.split('\n')
  let inFence: string | undefined
  let hasH1 = false
  for (const line of lines) {
    const fence = /^(?: {0,3})(`{3,}|~{3,})/.exec(line)
    if (inFence) {
      if (fence && fence[1]![0] === inFence[0] && fence[1]!.length >= inFence.length) inFence = undefined
      continue
    }
    if (fence) { inFence = fence[1]; continue }
    if (/^# \S/.test(line)) { hasH1 = true; break }
  }
  if (!hasH1) return markdown
  inFence = undefined
  return lines.map(line => {
    const fence = /^(?: {0,3})(`{3,}|~{3,})/.exec(line)
    if (inFence) {
      if (fence && fence[1]![0] === inFence[0] && fence[1]!.length >= inFence.length) inFence = undefined
      return line
    }
    if (fence) { inFence = fence[1]; return line }
    const heading = /^(#{1,5})( \S.*)$/.exec(line)
    return heading ? `#${heading[1]}${heading[2]}` : line
  }).join('\n')
}

/** Group shared providers into Information (facts) and Behavior (execution mode, role, and toolsets). */
export function assemblePromptV2(parts: SystemPromptSection[]) {
  const sections: SystemPromptSection[] = []
  for (const kind of GROUPS) {
    const group = parts.filter(part => {
      const normalized = part.kind === 'contract' ? 'behavior' : (part.kind ?? 'information')
      return normalized === kind
    })
    if (!group.length) continue
    const content = `# ${TITLES[kind]}`
    sections.push({
      name: `prompt-v2/${kind}`,
      kind,
      editability: 'fixed',
      content,
      characters: content.length,
      separatorBefore: sections.length ? '\n\n---\n\n' : '',
    })
    sections.push(...group.map((part, index) => {
      const normalized = demoteHeadings(part.content)
      return {
        ...part,
        content: normalized,
        characters: normalized.length,
        kind,
        editability: part.editability ?? 'fixed',
        separatorBefore: index === 0 ? '\n\n' : '\n\n---\n\n',
      }
    }))
  }
  return { sections, systemPrompt: sections.map(part => part.separatorBefore + part.content).join('') }
}
