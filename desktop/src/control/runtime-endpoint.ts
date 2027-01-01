/** Shared by the host and the Vite proxy. No process, credentials or filesystem access. */
export function normalizeLoopbackOrigin(apiBase: string): string | null {
  try {
    const url = new URL(apiBase)
    if (
      url.protocol !== 'http:' ||
      (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') ||
      url.username !== '' ||
      url.password !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null
    }
    return url.origin
  } catch {
    return null
  }
}

export function requireLoopbackOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256) throw new Error('A loopback HTTP origin is required')
  const origin = normalizeLoopbackOrigin(value)
  if (origin === null || (value !== origin && value !== `${origin}/`)) {
    throw new Error('A canonical loopback HTTP origin is required')
  }
  return origin
}

export type RuntimeEndpointMessage =
  | { type: 'shadow:runtime-ready'; apiBase: string }
  | { type: 'shadow:runtime-stopped' }

export function parseRuntimeEndpointMessage(value: unknown): RuntimeEndpointMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const data = value as Record<string, unknown>
  if (data.type === 'shadow:runtime-stopped' && Object.keys(data).length === 1) return { type: data.type }
  if (data.type !== 'shadow:runtime-ready' || Object.keys(data).length !== 2) return null
  try {
    return { type: data.type, apiBase: requireLoopbackOrigin(data.apiBase) }
  } catch { return null }
}
