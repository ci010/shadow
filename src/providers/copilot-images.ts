import { imageFromBytes } from '../utils/image-input.ts'
import { copilotHeaders } from './copilot.ts'
import { type ImageUsage, requestImage } from './image-request.ts'

export const DEFAULT_COPILOT_IMAGE_MODEL = 'gpt-image-2.5-flare'
export const COPILOT_IMAGES_PATH = '/images/generations'
export const COPILOT_IMAGE_EDITS_PATH = '/v1/images/edits'

export async function generateCopilotImage(
  apiBase: string,
  token: string,
  model: string,
  prompt: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
  onUsage?: (usage: ImageUsage) => void,
) {
  const url = `${apiBase.replace(/\/+$/, '')}${COPILOT_IMAGES_PATH}`
  return requestImage('Copilot', url, {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...copilotHeaders(),
  }, JSON.stringify({ model, prompt, n: 1, response_format: 'b64_json' }), signal, send, onUsage)
}

export async function editCopilotImage(
  apiBase: string,
  token: string,
  model: string,
  prompt: string,
  source: { bytes: Buffer; mime: string },
  signal: AbortSignal,
  send: typeof fetch = fetch,
  onUsage?: (usage: ImageUsage) => void,
) {
  signal.throwIfAborted()
  const { bytes, mime } = source
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
    throw new Error('Image edits require a PNG, JPEG or WebP source.')
  }
  imageFromBytes(bytes, mime)
  const body = new FormData()
  body.set('model', model)
  body.set('prompt', prompt)
  body.set('image', new Blob([new Uint8Array(bytes)], { type: mime }), `source.${mime.slice(6)}`)
  const url = `${apiBase.replace(/\/+$/, '')}${COPILOT_IMAGE_EDITS_PATH}`
  return requestImage('Copilot', url, {
    Authorization: `Bearer ${token}`,
    ...copilotHeaders(),
  }, body, signal, send, onUsage)
}
