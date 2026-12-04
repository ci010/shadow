/**
 * Utilities for parsing `OPTION:<text>` follow-up directives out of assistant replies.
 *
 * The assistant can offer 1-3 clickable next-step choices by placing line
 * directives outside code blocks:
 *
 *   OPTION: Run the test suite
 *   OPTION: Commit and push the changes
 *
 * Directives are stripped from the visible text and returned separately so the
 * UI can render them as interactive buttons and session self-check can inspect them.
 */

export const MAX_FOLLOW_UP_OPTIONS = 3

export interface ParsedFollowUpOptions {
  /** Text with OPTION: directives outside code removed. */
  text: string
  /** Ordered, deduplicated list of up to 3 follow-up options, or undefined if none. */
  options: string[] | undefined
}

/**
 * Parse `OPTION:` line directives out of `raw` content.
 * Code blocks (fenced and inline) are never parsed as directives.
 */
export function parseFollowUpOptions(raw: string): ParsedFollowUpOptions {
  const seen = new Set<string>()
  const options: string[] = []
  let stripped = false

  const replaced = raw.replace(
    /(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?=\n|$)|$)|(`+)[^\n]*?\2|^[ \t]*OPTION:[ \t]*([^\r\n]*)(?:\r?\n|$)/gmu,
    (match, _fence: string | undefined, _ticks: string | undefined, value: string | undefined) => {
      if (value === undefined) return match
      let option = value.trim()
      if (/^(["'`]).*\1$/.test(option)) option = option.slice(1, -1).trim()
      if (!option) return match
      stripped = true
      if (!seen.has(option) && options.length < MAX_FOLLOW_UP_OPTIONS) {
        seen.add(option)
        options.push(option)
      }
      return ''
    },
  )

  const text = stripped ? replaced.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '') : raw
  return { text, options: options.length ? options : undefined }
}
