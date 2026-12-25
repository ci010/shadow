import { fenceLanguage, prepareFenceHighlighter } from './file-highlighting.ts'
import { fenceTokens, MAX_CODE, type FenceToken } from './markdown-highlight.ts'

const cache = new Map<string, FenceToken[]>()
self.onmessage = async ({ data }: MessageEvent<{ language: string; text: string }>) => {
  const language = fenceLanguage(data.language)
  const text = data.text
  if (!language || text.length > MAX_CODE) return self.postMessage(null)
  try {
    const key = `${language}\0${text}`
    let tokens = cache.get(key)
    if (!tokens) {
      tokens = fenceTokens(await prepareFenceHighlighter(language), language, text)
      if (cache.size >= 64) cache.delete(cache.keys().next().value!)
      cache.set(key, tokens)
    }
    self.postMessage(tokens)
  } catch { self.postMessage(null) }
}
