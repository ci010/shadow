import { copilotHeaders } from './copilot.ts'
import { requestImage } from './image-request.ts'

export const DEFAULT_COPILOT_IMAGE_MODEL = 'gpt-image-2.5-flare'
export const COPILOT_IMAGES_PATH = '/images/generations'

export async function generateCopilotImage(
  apiBase: string,
  token: string,
  model: string,
  prompt: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
) {
  const url = `${apiBase.replace(/\/+$/, '')}${COPILOT_IMAGES_PATH}`
  return requestImage('Copilot', url, {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...copilotHeaders(),
  }, JSON.stringify({ model, prompt, n: 1, response_format: 'b64_json' }), signal, send)
}
