import { imageFromBytes, MAX_IMAGE_BYTES } from '../utils/image-input.ts'
import { ToolOutcomeUnknownError } from '../tools/tool.ts'
import { copilotHeaders } from './copilot.ts'

export const DEFAULT_COPILOT_IMAGE_MODEL = 'gpt-image-2.5-flare'
export const COPILOT_IMAGES_PATH = '/images/generations'

const MAX_BASE64 = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const MAX_RESPONSE_BYTES = MAX_BASE64 + 64 * 1024

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('Empty image response')
  const reader = response.body.getReader()
  try {
    if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('Oversized image response')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let size = 0
    let text = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('Oversized image response')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Single, non-retried POST; never follows redirects or fetches URLs in the response. */
export async function generateCopilotImage(
  apiBase: string,
  token: string,
  model: string,
  prompt: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
) {
  signal.throwIfAborted()
  let status: number | undefined
  try {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    const url = `${apiBase.replace(/\/+$/, '')}${COPILOT_IMAGES_PATH}`
    const response = await send(url, {
      method: 'POST',
      redirect: 'error',
      signal: requestSignal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...copilotHeaders(),
      },
      body: JSON.stringify({ model, prompt, n: 1, response_format: 'b64_json' }),
    })
    status = response.status
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error('Copilot returned an error')
    }
    const result = await readBoundedJson(response) as {
      data?: { b64_json?: unknown; media_type?: unknown }[]
      output_format?: unknown
    } | null
    requestSignal.throwIfAborted()
    const image = Array.isArray(result?.data) && result.data.length === 1 ? result.data[0] : undefined
    const encoded = image?.b64_json
    if (typeof encoded !== 'string' || !encoded || encoded.length > MAX_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
      (image?.media_type !== undefined && typeof image.media_type !== 'string')) throw new Error('Invalid image response')
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) throw new Error('Invalid base64 encoding')
    const mediaType = typeof image?.media_type === 'string'
      ? image.media_type
      : (typeof result?.output_format === 'string' ? `image/${result.output_format}` : undefined)
    return imageFromBytes(bytes, mediaType).part
  } catch {
    // Never surface remote payloads, headers, fetch causes, or credentials. A POST
    // may already have incurred charges even if no usable image was received.
    throw new ToolOutcomeUnknownError(`Copilot did not return a usable image${status === undefined ? '' : ` (HTTP ${status})`}. Charges may have occurred. Do not retry automatically.`)
  }
}
