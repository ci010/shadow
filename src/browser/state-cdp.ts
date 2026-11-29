import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { attachmentTarget } from './session-browsers.ts'
import { connectBrowserCdp } from './provider-fetch.ts'

/** No browser launch, navigation, decryption or probing arbitrary network hosts. */
export async function sourceCdpEndpoint(root: string, explicit: string | undefined, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  let endpoint = explicit
  if (!endpoint) {
    const file = await open(join(root, 'DevToolsActivePort'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let content: string
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > 4096) throw new Error('CDP metadata limit')
      const buffer = Buffer.alloc(4097)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      if (bytesRead > 4096) throw new Error('CDP metadata limit')
      content = buffer.subarray(0, bytesRead).toString('utf8')
    } finally { await file.close() }
    const [port, path] = content.trim().split(/\r?\n/)
    if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(path)) throw new Error('CDP unavailable')
    endpoint = `ws://127.0.0.1:${port}${path}`
  }
  attachmentTarget(endpoint)
  if (/^https?:/.test(endpoint)) {
    const response = await fetch(new URL('/json/version', endpoint), { redirect: 'error', signal })
    if (!response.ok) throw new Error('CDP unavailable')
    if (!response.body) throw new Error('CDP unavailable')
    const reader = response.body.getReader(), chunks: Buffer[] = []
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 65536) throw new Error('CDP metadata limit')
        chunks.push(Buffer.from(value))
      }
    } finally { await reader.cancel().catch(() => {}) }
    endpoint = JSON.parse(Buffer.concat(chunks).toString('utf8')).webSocketDebuggerUrl
    if (typeof endpoint !== 'string') throw new Error('CDP unavailable')
    attachmentTarget(endpoint)
  }
  return endpoint
}

/** Convert getCookies output to CookieParam, dropping machine-specific and read-only fields. */
export function portableCookies(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > 20000 || Buffer.byteLength(JSON.stringify(value)) > 8 * 1024 * 1024) throw new Error('Cookie state exceeds limit')
  return value.map(cookie => {
    if (!cookie || typeof cookie !== 'object' || ['name', 'value', 'domain', 'path'].some(key => typeof cookie[key] !== 'string')) throw new Error('Invalid cookie state')
    const result: Record<string, unknown> = {}
    for (const key of ['name', 'value', 'domain', 'path', 'secure', 'httpOnly', 'sameSite', 'priority', 'sameParty', 'sourceScheme', 'sourcePort', 'partitionKey']) if (cookie[key] !== undefined) result[key] = cookie[key]
    if (typeof cookie.expires === 'number' && cookie.expires > 0) result.expires = cookie.expires
    return result
  })
}

export async function exportCookies(endpoint: string, signal: AbortSignal): Promise<Record<string, unknown>[]> {
  signal.throwIfAborted()
  const client = await connectBrowserCdp(endpoint, 8 * 1024 * 1024)
  const abort = () => client.close()
  signal.addEventListener('abort', abort, { once: true })
  try { signal.throwIfAborted(); return portableCookies((await client.command('Storage.getCookies')).cookies) }
  finally { signal.removeEventListener('abort', abort); client.close() }
}

export async function importCookies(endpoint: string, cookies: unknown, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted()
  const values = portableCookies(cookies)
  const client = await connectBrowserCdp(endpoint, 8 * 1024 * 1024)
  const abort = () => client.close()
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    // Bounded commands; successful protocol acceptance is not a persistence guarantee.
    for (let offset = 0; offset < values.length; offset += 100) {
      signal.throwIfAborted()
      await client.command('Storage.setCookies', { cookies: values.slice(offset, offset + 100) })
    }
    return values.length
  } finally { signal.removeEventListener('abort', abort); client.close() }
}
