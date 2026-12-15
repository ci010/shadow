import { t } from './i18n.ts'
import { startImageReferenceDrag, type ImageReference } from './image-context.ts'

export interface MediaImageDragEntry {
  url: string
  name: string
  file?: File
  loading?: Promise<File | undefined>
}

export async function fetchImageBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { signal, credentials: 'same-origin', referrerPolicy: 'no-referrer' })
  if (!response.ok) throw new Error(t('Could not load this image.'))
  return response.blob()
}

export async function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error(t('Could not copy this image.'))
    context.drawImage(bitmap, 0, 0)
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw new Error(t('Could not copy this image.'))
    return png
  } finally {
    bitmap.close()
  }
}

export async function copyImageToClipboard(url: string, signal?: AbortSignal): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new Error(t('Image clipboard is unavailable in this browser.'))
  }
  // A click can arrive while the desktop window is still activating. Never queue
  // a write for an unrelated return to the app later.
  if (!document.hasFocus()) {
    window.focus()
    if (!document.hasFocus()) {
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer)
          window.removeEventListener('focus', finish)
          signal?.removeEventListener('abort', finish)
          if (document.hasFocus() && !signal?.aborted) resolve()
          else reject(new Error(t('Could not copy this image.')))
        }
        const timer = setTimeout(finish, 500)
        window.addEventListener('focus', finish)
        signal?.addEventListener('abort', finish)
      })
    }
  }
  signal?.throwIfAborted()
  // Start the write in the click handler, before fetching or decoding loses user activation.
  const png = fetchImageBlob(url, signal).then(blobToPngBlob).then(blob => {
    signal?.throwIfAborted()
    return blob
  })
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
  } catch {
    // Permission denial can precede the browser consuming the promised data.
    void png.catch(() => {})
    throw new Error(t('Could not copy this image.'))
  }
}

export function imageFileFromElement(img: HTMLImageElement, name: string): File | undefined {
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return undefined
  try {
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const context = canvas.getContext('2d')
    if (!context) return undefined
    context.drawImage(img, 0, 0)
    const dataUrl = canvas.toDataURL('image/png')
    const comma = dataUrl.indexOf(',')
    if (comma < 0) return undefined
    const binary = atob(dataUrl.slice(comma + 1))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const filename = /\.[a-z0-9]+$/i.test(name) ? name.replace(/\.[a-z0-9]+$/i, '.png') : `${name || 'image'}.png`
    return new File([bytes], filename, { type: 'image/png' })
  } catch {
    return undefined
  }
}

export function startMediaImageDrag(
  data: Pick<DataTransfer, 'setData' | 'effectAllowed'>,
  sourceKey: string,
  file: File,
): () => void {
  const reference: ImageReference = { sourceKey, file }
  return startImageReferenceDrag(data, reference)
}
