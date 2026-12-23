/**
 * Utilities for parsing `MEDIA:<path-or-url>` directives out of agent-generated text.
 *
 * The agent (or any tool) can embed attachments in its reply by placing one or
 * more directives at the end of a response line:
 *
 *   MEDIA:<path-or-url>
 *
 * Paths may contain spaces, and a label may precede the directive. Markers are
 * stripped from the visible text and returned separately so the channel can
 * forward them as images / file attachments.
 *
 * Example input:
 *   Here's the screenshot.
 *   MEDIA:uploads/screenshot.png
 *   MEDIA:https://example.com/chart.png
 *
 * Result:
 *   text  = "Here's the screenshot."
 *   media = ["uploads/screenshot.png", "https://example.com/chart.png"]
 */

export interface ParsedContent {
  /** Text with MEDIA: directives outside code removed. */
  text: string
  /** Ordered list of media paths or URLs extracted from the content, or undefined if none. */
  media: string[] | undefined
}

const MEDIA_DIRECTIVE_PATTERN = /(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?=\n|$)|$)|(`+)[^\n]*?\2|(?<![\p{L}\p{N}_])MEDIA:[ \t]*([^\r\n]+)/gu

function extractMediaPath(value: string): string {
  let path = value.trim()
  if (/^(["'`]).*\1$/.test(path)) path = path.slice(1, -1).trim()
  return path
}

/**
 * Parse `MEDIA:` directives out of `raw` content.
 * A directive consumes the rest of its line; code examples are never attachments.
 */
export function parseMediaFromContent(raw: string, marker?: (path: string) => string): ParsedContent {
  const media = new Set<string>()
  const text = raw.replace(
    MEDIA_DIRECTIVE_PATTERN,
    (match, _fence: string | undefined, _ticks: string | undefined, value: string | undefined) => {
      if (value === undefined) return match
      const path = extractMediaPath(value)
      if (!path) return match
      media.add(path)
      return marker?.(path) ?? ''
    },
  ).replace(/^\s*\n|\n\s*$/g, '')
  return { text, media: media.size ? [...media] : undefined }
}

/** Preserve the position of each explicit attachment, including repeated files. */
export function parseOrderedMedia(raw: string) {
  const parts: ({ type: 'text'; text: string } | { type: 'media'; path: string })[] = []
  let start = 0
  function appendText(end: number) {
    const text = raw.slice(start, end).replace(/^\s*\n|\r?\n\s*$/g, '')
    if (text.trim()) parts.push({ type: 'text', text })
  }
  for (const match of raw.matchAll(MEDIA_DIRECTIVE_PATTERN)) {
    if (match[3] === undefined) continue
    const path = extractMediaPath(match[3])
    if (!path) continue
    appendText(match.index)
    parts.push({ type: 'media', path })
    start = match.index + match[0].length
  }
  appendText(raw.length)
  return parts
}

/**
 * Rewrite `MEDIA:` directive targets outside code spans/fences using `rewrite`.
 * Directives whose target is unchanged or maps to undefined remain untouched.
 */
export function rewriteMediaInContent(raw: string, rewrite: (path: string) => string | undefined): string {
  return raw.replace(
    MEDIA_DIRECTIVE_PATTERN,
    (match, _fence: string | undefined, _ticks: string | undefined, value: string | undefined) => {
      if (value === undefined) return match
      const path = extractMediaPath(value)
      if (!path) return match
      const next = rewrite(path)
      if (!next || next === path) return match
      return `MEDIA:${next}`
    },
  )
}
