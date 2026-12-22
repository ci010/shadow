import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { isIPv4 } from 'node:net'
import { isAbsolute } from 'node:path'
import { Accounts, type Projects } from './accounts.ts'
import { openIdentityStore, token } from './store.ts'
import { portal } from './portal.ts'

import { workbenchHandler, type Workbench } from './workbench.ts'

/** Dedicated HTTPS listener. No reverse proxy headers or owner grants. */
export async function startIdentity(home: string, projects: Projects, env: NodeJS.ProcessEnv, team?: Workbench) {
  const origin = new URL(env.SHADOW_IDENTITY_ORIGIN ?? '')
  const host = env.SHADOW_IDENTITY_BIND ?? '127.0.0.1'
  if (origin.protocol !== 'https:' || origin.origin !== env.SHADOW_IDENTITY_ORIGIN || !origin.port ||
    Number(origin.port) < 1024 || !isIPv4(host) || !/^(127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
    throw new Error('Identity requires canonical HTTPS origin with explicit high port and private IPv4 bind address')
  }
  function file(path?: string) {
    if (!path || !isAbsolute(path)) throw new Error('Identity requires absolute certificate, TLS key and seed-key file paths')
    return readFileSync(path)
  }
  const seedKey = file(env.SHADOW_IDENTITY_SEED_KEY)
  const tls = { cert: file(env.SHADOW_IDENTITY_CERT), key: file(env.SHADOW_IDENTITY_TLS_KEY) }
  const db = team?.store.db ?? openIdentityStore(home)
  try {
    const accounts = new Accounts(db, seedKey, origin.origin, projects)
    const workbench = team && workbenchHandler(team, accounts, origin)
    const limits = new Map<string, number>()
    let reset = 0
    const server = createServer({ ...tls, minVersion: 'TLSv1.2', requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
      res.setHeader('Content-Type', 'application/json')
      try {
        if (req.headers.host !== origin.host) throw new Error()
        if (workbench && req.url !== '/account' && !req.url?.startsWith('/identity/')) {
          await workbench(req, res)
          return
        }
        if (req.method === 'GET' && (req.url === '/' || req.url === '/account')) {
          const nonce = token()
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
          res.end(portal(nonce, !!workbench))
          return
        }
        const action = /^\/identity\/([a-zA-Z]+)$/.exec(req.url ?? '')?.[1]
        if (!action || req.method !== 'POST' || req.headers.origin !== origin.origin ||
          req.headers['content-type'] !== 'application/json') throw new Error()
        const expectedUser = req.headers['x-shadow-user']
        if (expectedUser && accounts.admission(req.headers.cookie ?? '')?.user !== expectedUser) {
          res.statusCode = 401; res.end('{"error":"unauthorized"}'); return
        }
        if (Date.now() >= reset) { limits.clear(); reset = Date.now() + 60_000 }
        const ip = req.socket.remoteAddress!
        const count = limits.get(ip) ?? 0
        if (count >= 120 || limits.size >= 4096) throw new Error()
        limits.set(ip, count + 1)
        const chunks: Buffer[] = []
        let length = 0
        for await (const chunk of req) {
          length += chunk.length
          if (length > 65536) throw new Error()
          chunks.push(chunk)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString())
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
        const result = await accounts.handle(action, body, req.headers.cookie ?? '')
        if (result.cookies) res.setHeader('Set-Cookie', result.cookies)
        res.end(JSON.stringify(result.body))
      } catch {
        // In particular, never log JSON parse errors or WebAuthn payloads.
        if (res.headersSent || res.destroyed) { res.destroy(); return }
        res.statusCode = 403
        res.end('{"error":"denied"}')
      }
    })
    server.listen(Number(origin.port), host)
    await once(server, 'listening')
    return async () => {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
      if (!team) db.close()
    }
  } catch (error) { if (!team) db.close(); throw error }
}
