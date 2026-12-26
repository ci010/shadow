import { diffLines } from 'diff'

/** A bounded review excerpt, never an applicable patch or a substitute for native revisions. */
export function auditDiff(before: string, after: string): string {
  if (before === after) return ''
  if (before.length + after.length > 256 * 1024) return '[diff omitted: size limit]'
  // Conservative omission, not a claim to detect all secrets. Never save credentials in examples.
  const sensitive = /(?:password|passwd|secret|credentials?|private[-_ ]?key|api[-_ ]?key|access[-_ ]?token|authorization|bearer\s|cookie\s*[:=]|token\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[\w-]{8}|密码|密钥|令牌)/i
  if (sensitive.test(before) || sensitive.test(after)) return '[diff omitted: potentially sensitive]'
  const changes = diffLines(before, after, { maxEditLength: 512, timeout: 40 })
  if (!changes) return '[diff omitted: complexity limit]'
  const lines: string[] = []
  let old = 1, next = 1, hunk = false, length = 0
  for (const change of changes) {
    if (change.added || change.removed) {
      if (!hunk) lines.push(`@@ -${old} +${next} @@`)
      hunk = true
      for (const line of change.value.replace(/\n$/, '').split('\n')) lines.push((change.added ? '+' : '-') + line)
      if (!change.value.endsWith('\n')) lines.push('\\ No newline at end of file')
      length += change.value.length
      if (length > 4096) break
    } else hunk = false
    if (!change.added) old += change.count
    if (!change.removed) next += change.count
  }
  const excerpt = lines.join('\n')
  return excerpt.length > 4096 || length > 4096 ? `${excerpt.slice(0, 4070).replace(/[\uD800-\uDBFF]$/, '')}\n[diff truncated]` : excerpt
}
