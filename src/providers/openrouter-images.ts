import { type ImageUsage, requestImage } from './image-request.ts'

export const OPENROUTER_IMAGES_URL = 'https://openrouter.ai/api/v1/images'

export async function generateOpenRouterImage(apiKey: string, model: string, prompt: string, signal: AbortSignal,
  send: typeof fetch = fetch, onUsage?: (usage: ImageUsage) => void) {
  return requestImage('OpenRouter', OPENROUTER_IMAGES_URL, {
    Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
  }, JSON.stringify({ model, prompt, response_format: 'b64_json' }), signal, send, onUsage)
}
