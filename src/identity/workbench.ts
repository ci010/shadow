import { Hono } from 'hono'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isBackendPath } from '../gateway/route-kind.ts'
import { uiPlugin } from '../gateway/ui.ts'
import { grantTeamRequest, runTeam } from './team.ts'
import type { Accounts } from './accounts.ts'
import type { TeamStore } from './team-store.ts'

export interface Workbench {
  main: Hono
  store: TeamStore
  ui: string
}

// Deliberate business surface, not a launch-token proxy. Dedicated setup, device
// control, credential/approval, diagnostics and raw provider routes stay separate.
function productPath(path: string, read: boolean) {
  const route = path.replace(/^\/projects\/[a-zA-Z0-9_-]+(?=\/api\/)/, '')
  if (read && /^\/api\/(?:live|agent-types|config|config\/model-defaults|provider\/configured|models|app\/(?:model-defaults|agent-version-defaults|compaction|providers-availability)|workflows|automations|session-archives(?:\/.*)?|session-retirement)$/.test(route)) return true
  if (read && /^\/api\/(?:channels|microapps(?:\/[^/]+(?:\/(?:icon|status))?)?|audio\/status|io\/(?:capabilities|runs)|automations\/[^/]+\/(?:runs|profile))$/.test(route)) return true
  if (route === '/api/audio/transcribe') return true
  if (route.startsWith('/api/knowledge/learning-maintenance/owner-plans/') ||
    route === '/api/knowledge/learning-maintenance/apply') return false
  if (route.startsWith('/api/folders/picker/')) return read && route === '/api/folders/picker/devices'
  return /^\/api\/(?:projects|project|team|sessions|chat|folders|knowledge|media|actions|work|work-history|usage)(?:\/|$)/.test(route)
}

export function workbenchHandler(options: Workbench, accounts: Accounts, origin: URL) {
  const assets = new Hono()
  uiPlugin(options.ui)(assets)
  return async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET'
    const read = method === 'GET' || method === 'HEAD'
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.headers.upgrade) throw new Error()
    const url = new URL(req.url, origin)
    if (url.origin !== origin.origin || url.pathname !== req.url.split('?')[0]) throw new Error()
    const path = url.pathname
    const backend = isBackendPath(path)
    if ((!read && req.headers.origin !== origin.origin) || (req.headers.origin && req.headers.origin !== origin.origin) ||
      (backend && req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) throw new Error()
    const cookies = req.headers.cookie ?? ''
    // Polling, background presence and SSE must never keep an unattended browser signed in.
    const touch = path === '/' || path === '/api/team' || /\/api\/chat\/(send|message)$/.test(path)
    const admission = accounts.admission(cookies, touch)
    if (!admission || !options.store.admitted(admission.user) || (req.headers['x-shadow-user'] && req.headers['x-shadow-user'] !== admission.user)) {
      if (backend) { res.statusCode = 401; res.end('{"error":"unauthorized"}') }
      else { res.writeHead(303, { Location: '/account' }); res.end() }
      return
    }
    if (admission.renewal) res.setHeader('Set-Cookie', admission.renewal)
    const { user, live } = admission
    if (path === '/api/team' && method === 'GET') {
      const { projects, profile, displayNames } = (await accounts.handle('status', {}, cookies)).body as Record<string, unknown>
      res.end(JSON.stringify({ user, projects, profile, displayNames, initialUser: options.store.initial(), legacyOwner: false }))
      return
    }
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    let response: Response
    if (!backend) {
      if (!read || path === '/sw.js') throw new Error()
      response = await assets.fetch(new Request(url))
      if (response.headers.get('content-type')?.startsWith('text/html')) {
        res.statusCode = response.status
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'")
        res.end((await response.text()).replace('<head>', '<head><meta name="shadow-team" content="1">'))
        return
      }
    } else {
      const groupIndex = read && /^\/projects\/[a-zA-Z0-9_-]+\/api\/service-groups$/.test(path) && !url.search
      if (!groupIndex && !productPath(path, read)) throw new Error()
      const headers = new Headers()
      for (const key of ['accept', 'content-type', 'content-length', 'range', 'if-none-match', 'last-event-id']) {
        const value = req.headers[key]
        if (typeof value === 'string') headers.set(key, value)
      }
      const request = new Request(url, { method, headers, signal: abort.signal,
        ...(!read && { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' }) })
      grantTeamRequest(request, live)
      response = await runTeam(options.store, user, () => options.main.fetch(request))
      // A workspace file is data, never an active document in the account origin.
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'")
    }
    res.statusCode = response.status
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'etag', 'content-encoding']) {
      const value = response.headers.get(key)
      if (value) res.setHeader(key, value)
    }
    if (!response.body || method === 'HEAD') { res.end(); return }
    const timer = setInterval(() => { if (!live()) abort.abort() }, 1000)
    try { await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), res, { signal: abort.signal }) }
    finally { clearInterval(timer) }
  }
}
