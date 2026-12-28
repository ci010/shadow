/** Canonical wire origins only. HTTPS serializes default 443 without a port.
 * Keep in sync with desktop bootstrap and Android IrohPolicy. */
export function privateRelayUrl(value: unknown, { phone = false } = {}): URL | undefined {
  if (typeof value !== 'string') return
  let url: URL
  try { url = new URL(value) } catch { return }
  if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '9443') ||
    (value !== url.origin && value !== url.origin + '/')) return
  const host = url.hostname
  // URL has already validated and canonicalized bracketed IPv6. Desktop routes
  // historically support literals; Android's native policy does not.
  if (host.startsWith('[')) return phone ? undefined : url
  if (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    /(^|\.)(iroh\.network|iroh\.link|iroh\.com|number0\.net|n0\.computer|iroh\.computer)$/.test(host)) return
  return url
}
