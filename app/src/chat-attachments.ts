import { audioExtensions, videoExtensions } from '../../src/shared/native-media-extensions.ts'
import { serializeAttachmentReferences } from '../../src/utils/attachment-references.ts'
import { t } from './i18n.ts'
import type { ImageSource } from './image-context.ts'
import { apiUrl } from './api-url.ts'
import { createUuid } from './uuid.ts'
import { standardPhoto, standardPhotoCandidate, type PhotoQuality } from './chat-photo.ts'

export interface PendingChatAttachment {
  key: string
  file: File
  kind: 'image' | 'file'
  previewUrl?: string
  /** Stable draft token, retained when an image is edited or other files are removed. */
  reference?: string
  sourceKey?: string
  source?: ImageSource
}

export function updateImageAttachment(
  existing: readonly PendingChatAttachment[],
  sourceKey: string,
  file: File | null,
  options: {
    source?: ImageSource
    createObjectUrl?: (file: File) => string
    revokeObjectUrl?: (url: string) => void
    createId?: () => string
  } = {},
): PendingChatAttachment[] {
  const previous = existing.find(attachment => attachment.sourceKey === sourceKey)
  if (previous?.file === file) {
    return existing.map(attachment => attachment === previous && options.source
      ? { ...attachment, source: { ...options.source } } : attachment)
  }
  if (file && !isImageAttachment(file)) throw new Error(t('Only an image can be added from the image preview.'))
  const next: PendingChatAttachment | undefined = file ? {
    key: previous?.key ?? (options.createId ?? createUuid)(),
    sourceKey,
    ...(options.source ? { source: { ...options.source } } : {}),
    file,
    kind: 'image',
    previewUrl: (options.createObjectUrl ?? (image => URL.createObjectURL(image)))(file),
  } : undefined
  if (next) next.reference = previous?.reference ?? imageAttachmentReference(next)
  if (previous) revokeChatAttachmentPreviews([previous], options.revokeObjectUrl)
  if (!previous) return next ? [...existing, next] : [...existing]
  return existing.flatMap(attachment => attachment === previous ? next ? [next] : [] : [attachment])
}

/** Replace in place, preserving draft identity, order and any file-tree provenance. */
export function replaceDraftImageAttachment(
  existing: readonly PendingChatAttachment[],
  key: string,
  file: File,
  options: { createObjectUrl?: (file: File) => string; revokeObjectUrl?: (url: string) => void } = {},
): PendingChatAttachment[] {
  const previous = existing.find(item => item.key === key)
  if (!previous || previous.file === file) return [...existing]
  if (!isImageAttachment(file)) throw new Error(t('Only an image can be added from the image preview.'))
  const previewUrl = (options.createObjectUrl ?? (image => URL.createObjectURL(image)))(file)
  const replacement: PendingChatAttachment = {
    ...previous, file, kind: 'image', previewUrl,
    ...(previous.source ? { source: { ...previous.source, modified: true } } : {}),
  }
  revokeChatAttachmentPreviews([previous], options.revokeObjectUrl)
  return existing.map(item => item === previous ? replacement : item)
}

export interface UploadedChatAttachment extends PendingChatAttachment {
  path: string
}

export function imageAttachmentReference(attachment: PendingChatAttachment): string {
  // Code spans keep punctuation/Markdown in real filenames literal and readable.
  const label = `${JSON.stringify(attachment.file.name)} · image:${attachment.key}`
  const fence = '`'.repeat(Math.max(0, ...Array.from(label.matchAll(/`+/g), match => match[0].length)) + 1)
  return attachment.reference ?? `${fence} ${label} ${fence}`
}

export function insertAttachmentReference(text: string, reference: string, start: number, end = start): { text: string; cursor: number } {
  const before = text.slice(0, start)
  const after = text.slice(end)
  const inserted = `${before && !/\s$/.test(before) ? ' ' : ''}${reference}${after && !/^\s/.test(after) ? ' ' : ''}`
  return { text: before + inserted + after, cursor: before.length + inserted.length }
}

/** Only browser clipboard generic names are synthesized, never picker/native names. */
export function namePastedChatImages(files: readonly File[], createId: () => string = createUuid): File[] {
  return files.map(file => isImageAttachment(file) && /^(?:image|clipboard|pasted[- ]?image)(?:\.(?:png|jpe?g|gif|webp|bmp))?$/i.test(file.name)
    ? new File([file], `${t('Pasted image')} ${createId().slice(0, 8)}.${file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : (file.type.split('/')[1] || 'png')}`, { type: file.type, lastModified: file.lastModified })
    : file)
}

const PASTED_TEXT_MIN_LENGTH = 4_000

/** Keep short paste inline and preserve the original text verbatim in the file. */
export function longPastedTextFile(text: string | undefined, createId: () => string = createUuid): File | undefined {
  if (!text || text.trim().length < PASTED_TEXT_MIN_LENGTH) return
  return new File([text], `${t('Pasted text')} ${createId().slice(0, 8)}.txt`, { type: 'text/plain' })
}

/** Future sends remain raw text; media admission and ordering are unchanged. */
export function composeImageReferenceMessage(content: string, attachments: readonly UploadedChatAttachment[]): string {
  const block = serializeAttachmentReferences(attachments.map(attachment => ({
    path: attachment.path, name: attachment.file.name, kind: attachment.kind,
    ...(attachment.kind === 'image' ? { reference: imageAttachmentReference(attachment) } : {}),
    ...(attachment.source ? { source: attachment.source.path, modified: attachment.source.modified } : {}),
  })))
  return [content, block].filter(Boolean).join('\n\n')
}

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'bmp',
  'tiff',
  'tif',
  'svg',
  'avif',
  'heic',
  'heif',
])

function attachmentSignature(file: Pick<File, 'name' | 'size' | 'lastModified' | 'type'>): string {
  return [file.name, file.size, file.lastModified, file.type].join('\u0000')
}

export function isImageAttachment(file: Pick<File, 'name' | 'type'>): boolean {
  if (typeof file.type === 'string' && file.type.toLowerCase().startsWith('image/')) return true
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_EXTENSIONS.has(ext)
}

const mediaExtensions = [...audioExtensions, ...videoExtensions]
export const remoteChatAccept = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', ...mediaExtensions].join(',')

export function isAudioVideoAttachment(file: Pick<File, 'name'>): boolean {
  return mediaExtensions.includes(file.name.slice(file.name.lastIndexOf('.')).toLowerCase())
}

/** Picker hint only. Main checks the actual uploaded bytes and session ownership. */
export function isRemoteChatMedia(file: Pick<File, 'name' | 'type'>): boolean {
  return isAudioVideoAttachment(file) || /\.(png|jpe?g|gif|webp)$/i.test(file.name)
    || /^image\/(png|jpeg|gif|webp)$/i.test(file.type)
}

export function assertRemoteChatMedia(files: readonly Pick<File, 'name' | 'type'>[]): void {
  if (files.some(file => !isRemoteChatMedia(file))) {
    throw new Error(t('Remote conversations support PNG, JPEG, GIF and WebP images, audio and video only. Attachments stay on Main.'))
  }
}

export function clipboardChatFiles(data: {
  files?: Iterable<File>
  items?: Iterable<Pick<DataTransferItem, 'kind' | 'type' | 'getAsFile'> & {
    webkitGetAsEntry?: () => { isDirectory: boolean } | null
  }>
} | null): File[] {
  if (!data) return []
  if (Array.from(data.items ?? []).some(item => item.kind === 'file' && item.webkitGetAsEntry?.()?.isDirectory)) {
    throw new Error(t('Folders cannot be pasted as attachments. Copy files instead.'))
  }
  const files = Array.from(data.files ?? [])
  if (files.length) return files
  for (const item of data.items ?? []) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (!file) throw new Error(t('Could not read the clipboard file. Paste again or use Add file.'))
    files.push(file)
  }
  return files
}

export function nativeClipboardChatFiles(files: readonly {
  name: string; bytes: Uint8Array; lastModified: number
}[]): File[] {
  return files.map(file => new File([new Uint8Array(file.bytes)], file.name, { lastModified: file.lastModified }))
}

export function droppedChatFiles(data: {
  files?: Iterable<File>
  items?: Iterable<Pick<DataTransferItem, 'kind' | 'getAsFile'> & {
    webkitGetAsEntry?: () => { isDirectory: boolean } | null
  }>
} | null): File[] {
  if (!data) return []
  const items = Array.from(data.items ?? []).filter(item => item.kind === 'file')
  if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
    throw new Error(t('Folders cannot be attached by dropping them. Drop files instead.'))
  }
  const files = Array.from(data.files ?? [])
  if (files.length) return files
  return items.map(item => {
    const file = item.getAsFile()
    if (!file) throw new Error(t('Could not read the dropped file. Drop it again or use Add file.'))
    return file
  })
}

export function canSendChatMessage(
  text: string,
  contextCount: number,
  attachmentCount: number,
): boolean {
  return !!text.trim() || contextCount > 0 || attachmentCount > 0
}

export function appendChatAttachments(
  existing: readonly PendingChatAttachment[],
  files: readonly File[],
  options: {
    createObjectUrl?: (file: File) => string
    createId?: () => string
  } = {},
): PendingChatAttachment[] {
  const createObjectUrl = options.createObjectUrl ?? (file => URL.createObjectURL(file))
  const createId = options.createId ?? createUuid
  const seen = new Set(existing.map(attachment => attachmentSignature(attachment.file)))
  const next = [...existing]
  for (const file of files) {
    const signature = attachmentSignature(file)
    if (seen.has(signature)) continue
    seen.add(signature)
    const image = isImageAttachment(file)
    const attachment: PendingChatAttachment = {
      key: createId(),
      file,
      kind: image ? 'image' : 'file',
      ...(image ? { previewUrl: createObjectUrl(file) } : {}),
    }
    if (image) attachment.reference = imageAttachmentReference(attachment)
    next.push(attachment)
  }
  return next
}

export function revokeChatAttachmentPreviews(
  attachments: readonly Pick<PendingChatAttachment, 'previewUrl'>[],
  revokeObjectUrl: (url: string) => void = url => URL.revokeObjectURL(url),
): void {
  for (const attachment of attachments) {
    if (attachment.previewUrl) revokeObjectUrl(attachment.previewUrl)
  }
}

function invalidUploadResponse(): Error {
  return new Error(t('Main returned an invalid attachment upload response. Retry.'))
}

async function uploadOneChatAttachment(
  apiBase: string,
  chatId: string,
  attachment: PendingChatAttachment,
  signal: AbortSignal,
  request: typeof fetch,
  parentSessionId?: string,
): Promise<UploadedChatAttachment> {
  // Keep small files on the multipart endpoint. Larger supported media goes
  // straight to a private upload stream, without buffering a multipart body.
  const file = attachment.file
  const stream = file.size > 5 * 1024 * 1024 && (isAudioVideoAttachment(file) || /\.(png|jpe?g|gif|webp)$/i.test(file.name))
  const fields = stream ? new URLSearchParams() : new FormData()
  fields.set('chatId', chatId)
  if (parentSessionId) fields.set('parentSessionId', parentSessionId)
  if (fields instanceof FormData) fields.set('file', file)
  else fields.set('file', file.name)
  const url = apiUrl(apiBase, '/api/chat/upload')
  const response = await request(stream ? `${url}?${fields}` : url, {
    method: 'POST',
    ...(fields instanceof FormData ? { body: fields } : { body: file, headers: { 'Content-Type': 'application/octet-stream' } }),
    signal,
  })
  if (!response.ok) {
    let message = t('Could not upload attachment. Retry.')
    try {
      const body = await response.json() as { error?: unknown }
      if (typeof body?.error === 'string' && body.error) message = body.error
    } catch { /* ignore non-JSON errors */ }
    throw new Error(message)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw invalidUploadResponse()
  }
  if (
    typeof body !== 'object' || body === null || Array.isArray(body) ||
    !('path' in body) || typeof body.path !== 'string' || !body.path
  ) {
    throw invalidUploadResponse()
  }
  return { ...attachment, path: body.path }
}

export async function uploadChatAttachments(
  apiBase: string,
  chatId: string,
  attachments: readonly PendingChatAttachment[],
  signal: AbortSignal,
  request: typeof fetch = fetch,
  parentSessionId?: string,
  options: { quality?: PhotoQuality; progress?: (completed: number) => void } = {},
): Promise<UploadedChatAttachment[]> {
  if (attachments.length === 0) return []
  const batch = new AbortController()
  const combined = AbortSignal.any([signal, batch.signal])
  const results: UploadedChatAttachment[] = []
  let next = 0, completed = 0
  // Decode only one photo at a time, overlapping the previous upload.
  let decoding = Promise.resolve()
  async function worker() {
    while (next < attachments.length) {
      combined.throwIfAborted()
      const index = next++
      const attachment = attachments[index]!
      let file = attachment.file
      if (options.quality === 'standard' && !attachment.sourceKey && standardPhotoCandidate(file)) {
        decoding = decoding.then(async () => {
          combined.throwIfAborted()
          file = await standardPhoto(file, combined)
        })
        await decoding
      }
      combined.throwIfAborted()
      const attempt = AbortSignal.any([combined, AbortSignal.timeout(60_000)])
      results[index] = await uploadOneChatAttachment(apiBase, chatId, { ...attachment, file }, attempt, request, parentSessionId)
      attempt.throwIfAborted()
      options.progress?.(++completed)
    }
  }
  try {
    await Promise.all([worker(), worker()])
    return results
  } catch (error) {
    batch.abort()
    throw error
  }
}
