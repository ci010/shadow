import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer as http, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http'
import { createServer as https } from 'node:https'
import { isEndpoint, isHex32, verifyTicket } from './proof.ts'
import { openStore } from './store.ts'

type Options = {
  dbPath: string
  adminToken: string
  callbackToken: string
  now?: () => number
}

function authorize(token: string) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(token)) throw new Error('Invalid relay token')
  const digest = (value: string) => createHash('sha256').update(value).digest()
  const expected = digest(`Bearer ${token}`)
  return (req: IncomingMessage) => {
    const header = req.headersDistinct.authorization
    return header?.length === 1 && timingSafeEqual(expected, digest(header[0]))
  }
}

async function body(req: IncomingMessage, limit: number) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
      req.headers['content-encoding'] || Number(req.headers['content-length']) > limit) return
  const parts: Buffer[] = []
  let length = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length
    if (length > limit) return
    parts.push(part)
  }
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
  if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
}

function respond(res: ServerResponse, status: number, internal = false) {
  const ok = status === 200
  if (!ok) res.setHeader('Connection', 'close')
  res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': internal ? 'text/plain' : 'application/json' })
  res.end(internal ? String(ok) : JSON.stringify({ ok }))
}

export function createRelayAuth(options: Options) {
  const { dbPath, adminToken, callbackToken } = options
  if (!dbPath || adminToken === callbackToken) throw new Error('Database and distinct relay credentials required')
  const admin = authorize(adminToken)
  const callback = authorize(callbackToken)
  const store = openStore(dbPath, options.now ?? Date.now)

  const internalHandler: RequestListener = (req, res) => {
    const ids = req.headersDistinct['x-iroh-endpoint-id']
    let allowed = false
    try {
      allowed = req.method === 'POST' && req.url === '/internal/check' && callback(req) &&
        !req.headers['transfer-encoding'] && (req.headers['content-length'] ?? '0') === '0' &&
        ids?.length === 1 && isEndpoint(ids[0]) && store.allowed(ids[0])
    } catch { /* Fail closed without exposing storage errors. */ }
    respond(res, allowed ? 200 : 403, true)
  }

  async function dispatch(req: IncomingMessage) {
    const route = req.url
    const proof = route === '/v1/redeem' || route === '/v1/receipt'
    if (req.method !== 'POST' || !route || (!proof && !['/v1/check', '/v1/tickets', '/v1/sync', '/v1/cancel'].includes(route))) return 404
    if (!proof && !admin(req)) return 403
    const data = await body(req, route === '/v1/sync' ? 80 * 1024 : 1024)
    if (!data) return 400
    const fields = Object.keys(data).length
    const { ticketHash, expiresAt, ticket, endpointId, signature, revision, endpoints } = data
    switch (route) {
      case '/v1/check':
        return fields === 0 ? 200 : 400
      case '/v1/tickets':
        if (fields !== 2 || !isHex32(ticketHash) || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return 400
        return store.issue(ticketHash, expiresAt) ? 200 : 400
      case '/v1/receipt':
      case '/v1/redeem': {
        if (fields !== 3 || !isEndpoint(endpointId)) return 403
        const hash = verifyTicket(ticket, endpointId, signature)
        if (!hash) return 403
        return (route === '/v1/receipt' ? store.receipt(hash, endpointId) : store.redeem(hash, endpointId)) ? 200 : 403
      }
      case '/v1/cancel':
        if (fields !== 1 || !isHex32(ticketHash)) return 400
        return store.cancel(ticketHash) ? 200 : 400
      case '/v1/sync':
        if (fields !== 2 || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0 ||
            !Array.isArray(endpoints) || endpoints.length > 1024 || !endpoints.every(isEndpoint) ||
            new Set(endpoints).size !== endpoints.length) return 400
        return store.sync(revision, endpoints) ? 200 : 409
      default: return 404
    }
  }

  const publicHandler: RequestListener = async (req, res) => {
    const deadline = setTimeout(() => req.destroy(), 10_000)
    try {
      const status = await dispatch(req).catch(() => 400)
      if (!res.destroyed) respond(res, status)
    } finally {
      clearTimeout(deadline)
    }
  }
  return { publicHandler, internalHandler, close: store.close }
}

/** A native IPv6 relay shares the host with Auth. Its callback stays on
 * loopback, unlike Compose where it must cross the private container network. */
export function relayListeners(host = '127.0.0.1') {
  if (host !== '127.0.0.1' && host !== '0.0.0.0' && host !== '::' && host !== '::1') throw new Error('Invalid bind address')
  const ipv6 = host === '::' || host === '::1'
  return {
    external: { host, port: 8443, ...(ipv6 && { ipv6Only: true }) },
    internal: { host: ipv6 ? '127.0.0.1' : host, port: 8787 },
  }
}

function start() {
  process.umask(0o077)
  const env = (key: string) => {
    const value = process.env[`SHADOW_RELAY_${key}`]
    if (!value) throw new Error('Missing relay configuration')
    return value
  }
  const token = (key: string) => {
    const value = readFileSync(env(key), 'utf8').trim()
    if (value.length < 32) throw new Error('Short relay credential')
    return value
  }
  const listeners = relayListeners(process.env.SHADOW_RELAY_BIND)
  const auth = createRelayAuth({
    dbPath: env('DB'), adminToken: token('ADMIN_FILE'), callbackToken: token('CALLBACK_FILE'),
  })
  const limits = {
    maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10_000,
    connectionsCheckingInterval: 1000, keepAliveTimeout: 5000,
  }
  const external = https({
    ...limits, cert: readFileSync(env('CERT_FILE')), key: readFileSync(env('KEY_FILE')),
    minVersion: 'TLSv1.2', handshakeTimeout: 5000,
  }, auth.publicHandler)
  const internal = http(limits, auth.internalHandler)
  for (const server of [external, internal]) {
    server.maxConnections = 256
    server.setTimeout(10_000)
    server.on('error', fail)
  }
  external.listen(listeners.external)
  internal.listen(listeners.internal)
  function shutdown() {
    external.close()
    internal.close()
    external.closeAllConnections()
    internal.closeAllConnections()
    auth.close()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

function fail(): never {
  console.error('Relay auth startup or listener failure')
  process.exit(1)
}

if (import.meta.main) {
  try { start() } catch { fail() }
}
