import { audioExtensions, videoExtensions } from '../../src/shared/native-media-extensions.ts'
import { parseAttachmentReferences } from '../../src/utils/attachment-references.ts'
import { parseFollowUpOptions } from '../../src/utils/followup-options.ts'
import { isHistoryImage, isHistoryImageScheme } from './history-image.ts'
import { t } from './i18n.ts'
import { parseMediaFromContent } from '../../src/utils/media-parse.ts'
import { conversationFilePath } from './conversation-file-link.ts'
import type { OpenFile } from './file-workbench.ts'
import type { SessionDetails } from './session-details.ts'

export type AttachmentKind = 'image' | 'video' | 'audio' | 'file'

/** Map local attachment paths to the existing workdir browser; remote display paths are not roots. */
export function attachmentFile(path: string, workdir?: SessionDetails['workdir']): OpenFile | undefined {
  if (isHistoryImageScheme(path) || workdir?.kind !== 'local' || workdir.available === false || !workdir.displayPath
    || !path || /[\u0000-\u001f\u007f]/.test(path)) return undefined
  const root = workdir.displayPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const windows = /^[a-z]:\//i.test(`${root}/`) || root.startsWith('//')
  let relative = path.replace(/\\/g, '/')
  if (/^(?:[a-z]:\/|\/)/i.test(relative)) {
    const prefix = `${root}/`
    if (!(windows ? relative.toLowerCase().startsWith(prefix.toLowerCase()) : relative.startsWith(prefix))) return undefined
    relative = relative.slice(prefix.length)
  }
  // MEDIA contains raw filenames, not URLs: preserve literal %, #, and ? characters.
  return conversationFilePath(relative)
}

/** Never reconstruct a workdir from an absolute display path or an attachment basename. */
export function canvasFile(header: string | null, sessionId: string): OpenFile | undefined {
  if (!header) return
  try {
    const data = JSON.parse(decodeURIComponent(header))
    if (typeof data?.path !== 'string' || !/\.html?$/i.test(data.path)) return
    const file = conversationFilePath(data.path)
    if (!file || file.path !== data.path) return
    if (data.attachment !== undefined) {
      if (data.attachment !== true || !file.path.startsWith('uploads/')) return
      return { ...file, source: { sessionId }, attachmentPath: file.path }
    }
    if (data.sessionWorkspace === true && data.folderId === undefined) return { ...file, source: { sessionWorkspace: true } }
    if (typeof data.folderId === 'string' && data.folderId && data.sessionWorkspace === undefined) return { ...file, source: { folderId: data.folderId } }
  } catch { /* Non-Canvas servers still support the original, single-file attachment. */ }
}

export function attachmentName(path: string): string {
  if (isHistoryImageScheme(path) || /^data:image\//i.test(path)) return t('Image')
  let name = path
  if (/^https?:\/\//i.test(path)) {
    try { name = decodeURIComponent(new URL(path).pathname) } catch { /* Keep the original name for malformed URLs. */ }
  }
  return name.split(/[\\/]/).pop() || t('Attachment')
}

export function attachmentExtension(path: string): string {
  const name = attachmentName(path)
  return name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
}

export function attachmentKind(path: string): AttachmentKind {
  if (isHistoryImage(path) || /^data:image\//i.test(path)) return 'image'
  const ext = attachmentExtension(path)
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'tif', 'svg', 'avif', 'heic', 'heif'].includes(ext)) return 'image'
  if (ext === 'ogv' || videoExtensions.includes(`.${ext}`)) return 'video'
  if (audioExtensions.includes(`.${ext}`)) return 'audio'
  return 'file'
}

/** Keep literal code examples intact; file markers outside code represent message attachments. */
export function messageAttachments(
  content: string,
  media: readonly string[] = [],
  inline = false,
): { text: string; paths: string[]; options?: string[]; parts?: { text: string; paths: string[] }[] } {
  // Shield XML-looking references from the legacy MEDIA/[file:] grammars too.
  // Attribute text (including a forged path or code example) is never media input.
  let placeholder = '\u0000attachment-reference:'
  while (content.includes(placeholder)) placeholder += ':'
  const xmlBlocks: string[] = []
  const shielded = content.replace(/<attachment-references\b[^>]*>[\s\S]*?(?:<\/attachment-references>|$)/g, block => {
    xmlBlocks.push(block)
    return `${placeholder}${xmlBlocks.length - 1}\u0000`
  })
  // Keep positions through file/XML/OPTION cleanup without interpreting Markdown twice.
  const separator = `${placeholder}media\u0000`
  const positioned: string[] = []
  const parsed = parseMediaFromContent(shielded, inline ? path => {
    positioned.push(path)
    return `\n${separator}`
  } : undefined)
  const attachmentOrder = [...media, ...(parsed.media ?? [])]
  const paths = new Set(attachmentOrder)
  const text = parsed.text.replace(
    /(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?=\n|$)|$)|(`+)[^\n]*?\2|\[file:\s*([^\]\r\n]+)\]/g,
    (match, _fence: string | undefined, _ticks: string | undefined, file: string | undefined) => {
      if (!file?.trim()) return match
      if (!paths.has(file.trim())) attachmentOrder.push(file.trim())
      paths.add(file.trim())
      return ''
    },
  ).trim()
  // XML is display metadata only: it can never add a path or initiate a fetch.
  // History images may be encoded data URLs rather than their upload paths.
  const restored = xmlBlocks.reduce((value, block, index) => value.replace(`${placeholder}${index}\u0000`, () => block), text)
  const projected = restored.replace(
    /(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?=\n|$)|$)|(`+)[^\n]*?\2|^<attachment-references version="1">\n[\s\S]*?\n<\/attachment-references>(?=\n|$)/gm,
    (block, fence: string | undefined, ticks: string | undefined) => {
      if (fence || ticks) return block
      const refs = parseAttachmentReferences(block)
      if (!refs || refs.length !== attachmentOrder.length) return block
      const images = attachmentOrder.filter(path => attachmentKind(path) === 'image')
      if (refs.filter(ref => ref.kind === 'image').length !== images.length) return block
      if (refs.some(ref => ref.kind !== 'image' && !paths.has(ref.path))) return block
      return ''
    },
  ).trim()
  const { text: cleanText, options } = parseFollowUpOptions(projected)
  const body = { paths: [...paths], ...(options ? { options } : {}) }
  if (!positioned.length) return { ...body, text: cleanText }
  const chunks = cleanText.split(separator)
  const parts: { text: string; paths: string[] }[] = []
  const remaining = new Set(paths)
  for (const [index, chunk] of chunks.entries()) {
    const path = positioned[index]
    const text = chunk.trim()
    if (text || !parts.length) parts.push({ text, paths: [] })
    if (path && remaining.delete(path)) parts[parts.length - 1]!.paths.push(path)
  }
  parts[parts.length - 1]!.paths.push(...remaining)
  return { ...body, text: cleanText.replaceAll(`\n${separator}`, '').replaceAll(separator, '').trim(), parts }
}
