import { apiUrl } from './api-url.ts'

export interface CacheKey { id: string; key: string; scope: string; expiresAt: number }
export function createProjectSecretsClient(base: string, request: typeof fetch = fetch) {
  async function json(path: string, signal: AbortSignal, method = 'GET'): Promise<unknown> {
    const response = await request(apiUrl(base, path), { method, signal, cache: 'no-store' })
    // Never propagate server bodies into UI errors or diagnostic logs.
    if (!response.ok) throw new Error('Secret management request failed')
    return response.json()
  }
  return {
    async list(signal: AbortSignal): Promise<{ names: string[]; entries: CacheKey[] }> {
      const [secrets, cache] = await Promise.all([json('/api/project-secrets/keys', signal), json('/api/project-secrets/cache', signal)])
      const names = (secrets as { names?: unknown })?.names
      const entries = (cache as { entries?: unknown })?.entries
      if (!Array.isArray(names) || !names.every(name => typeof name === 'string') || !Array.isArray(entries)
        || !entries.every(item => item && typeof item.id === 'string' && /^[a-f0-9]{64}$/.test(item.id) && typeof item.key === 'string' && typeof item.scope === 'string' && Number.isFinite(item.expiresAt))) throw new Error('Invalid secret metadata')
      return { names: [...names], entries: entries.map(({ id, key, scope, expiresAt }) => ({ id, key, scope, expiresAt })) }
    },
    remove: (kind: 'secret' | 'cache', id: string, signal: AbortSignal) => json(`${kind === 'secret' ? '/api/project-secrets/keys' : '/api/project-secrets/cache'}/${encodeURIComponent(id)}`, signal, 'DELETE'),
  }
}
