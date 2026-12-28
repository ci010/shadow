import { t } from './i18n.ts'
export function mobileResourcePath(value: string, origin: string): string | null {
  let url: URL
  try { url = new URL(value, origin) } catch { return null }
  if (url.origin !== origin || url.username || url.password || /%(?:2f|5c|2e)/i.test(url.pathname)) return null
  // Markdown-relative static assets use the same exact-file raw endpoint.
  const staticMatch = url.pathname.match(/^(.*\/api\/(?:sessions|folders)\/[^/]+)\/static\/(.+)$/)
  if (staticMatch) {
    url.pathname = `${staticMatch[1]}/raw`
    url.search = ''
    try { url.searchParams.set('path', staticMatch[2].split('/').map(decodeURIComponent).join('/')) }
    catch { return null }
  }
  if (!/^(?:\/projects\/[^/]+)?\/api\/(?:media|(?:sessions|folders)\/[^/]+\/raw|io\/runs\/[^/]+\/artifacts\/[^/]+)$/.test(url.pathname)) return null
  url.searchParams.delete('ticket')
  return url.pathname + url.search
}
export function validateResourceTicket(data: unknown, path: string, origin: string, relative = false): { url: string; expires: number } {
  const value = data as Record<string, unknown> | null
  if (!value || value.version !== 1 || typeof value.url !== 'string' || typeof value.expiresAt !== 'string') throw new Error(t('Main returned an invalid resource ticket.'))
  if (relative && (!/^\/(?!\/)/.test(value.url) || /[\\\s]/.test(value.url))) throw new Error(t('Main returned an invalid resource ticket.'))
  const url = new URL(value.url, relative ? origin : undefined)
  const expires = Date.parse(value.expiresAt)
  if (url.origin !== origin || url.protocol !== new URL(origin).protocol || url.username || url.password || url.hash ||
    !url.searchParams.get('ticket') || mobileResourcePath(url.href, origin) !== path ||
    !Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 65_000) {
    throw new Error(t('Main returned an invalid resource ticket.'))
  }

  return { url: url.href, expires }
}
