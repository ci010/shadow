import { MAX_CHILD_MCP_RESULT_BYTES } from '../mcp/child-contract.ts'
import { completedToolFailure, type ToolResult } from '../tools/tool.ts'
import { modelCopy } from '../utils/chat-image-file.ts'
import { imageFromBytes, MAX_IMAGE_PIXELS } from '../utils/image-input.ts'
import { imageHeader, MAX_CHAT_IMAGE_PIXELS } from '../utils/image-variants.ts'

const prefix = 'data:image/png;base64,'
const fits = (result: ToolResult) => Buffer.byteLength(JSON.stringify({ result })) <= MAX_CHILD_MCP_RESULT_BYTES

/** Budget the actual Child envelope (including UTF-8 metadata and base64),
 * not just the encoded image. Both local and paired hosts use this path. */
export async function fitDesktopScreenshot(result: ToolResult, signal: AbortSignal): Promise<ToolResult> {
  signal.throwIfAborted()
  if (typeof result === 'string' || result.isError) return result
  const images = result.content.filter(part => part.type === 'image_url')
  if (images.length !== 1 || !images[0].image_url.url.startsWith(prefix)) return result
  const data = images[0].image_url.url.slice(prefix.length)
  try {
    const bytes = Buffer.from(data, 'base64')
    const { width, height } = imageHeader(bytes, 'image/png')
    if (!width || !height || width * height > MAX_CHAT_IMAGE_PIXELS || Math.max(width, height) > 65535) throw new Error('Invalid screenshot dimensions')
    if (width * height <= MAX_IMAGE_PIXELS && data.length <= MAX_CHILD_MCP_RESULT_BYTES && fits(result)) return result
    if (bytes.toString('base64') !== data) throw new Error('Invalid screenshot encoding')

    // The server may repeat the PNG inside both text and structuredContent.
    const content: typeof result.content = result.content.map(part => part.type === 'text'
      ? { ...part, text: part.text.replaceAll(data, '[PNG omitted]') }
      : { type: 'image_url' as const, image_url: { url: 'data:image/webp;base64,', detail: 'auto' as const } })
    const note = { type: 'text' as const, text: `Screenshot ${width}x${height}; WebP preview 2048x2048.` }
    content.push(note)
    const output = { ...result, content }
    const available = MAX_CHILD_MCP_RESULT_BYTES - Buffer.byteLength(JSON.stringify({ result: output }))
    if (available < 4) throw new Error('Screenshot metadata exceeds budget')
    const copy = await modelCopy(bytes, Math.floor(available / 4) * 3, signal)
    signal.throwIfAborted()
    const preview = imageFromBytes(copy, 'image/webp')
    if (Math.max(preview.width, preview.height) > 2048) throw new Error('Invalid preview dimensions')
    content[result.content.indexOf(images[0])] = preview.part
    note.text = `Screenshot ${width}x${height}; WebP preview ${preview.width}x${preview.height}.`
    if (fits(output)) return output
  } catch {
    signal.throwIfAborted()
  }
  return completedToolFailure({ isError: true, content: [{ type: 'text', text: 'Could not prepare a valid desktop screenshot within the image transfer limit.' }] })
}
