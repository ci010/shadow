import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { projectDataPaths } from '../utils/data-paths.ts'
import { parseCopilot } from './copilot.ts'

const MAX_BYTES = 8 * 1024 * 1024

/** A separate Project store: no SessionManager, provider, tool or recovery records. */
function openArchives(home: string) {
  const dir = projectDataPaths(home).state
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session-imports.sqlite')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!lstatSync(dir).isDirectory() || (stat && !stat.isFile())) throw new Error('Invalid import storage')
  const db = new DatabaseSync(file, { allowExtension: false })
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS copilot_v1 (
      project TEXT NOT NULL, id TEXT NOT NULL, meta TEXT NOT NULL, events TEXT NOT NULL,
      PRIMARY KEY(project, id))`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function registerSessionImports(app: Hono, options: {
  home: string
  projectId: string
  authorize: (request: Request) => boolean | Promise<boolean>
  available: () => boolean
}) {
  const { projectId } = options
  let db: DatabaseSync | undefined
  const store = () => db ??= openArchives(options.home)
  const routes = new Hono()
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (!await options.authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
    if (!projectId || c.req.header('X-Shadow-Import-Project') !== projectId) return c.json({ error: 'project_required' }, 400)
    if (!options.available()) return c.json({ error: 'project_unavailable' }, 503)
    return next()
  })
  routes.use('*', bodyLimit({ maxSize: MAX_BYTES, onError: c => c.json({ error: 'too_large' }, 413) }))
  routes.get('/', c => {
    const rows = store().prepare('SELECT meta FROM copilot_v1 WHERE project=? ORDER BY rowid DESC').all(projectId)
    return c.json({ archives: rows.map(row => JSON.parse(String(row.meta))) })
  })
  routes.get('/:id', c => {
    const row = store().prepare('SELECT meta, events FROM copilot_v1 WHERE project=? AND id=?').get(projectId, c.req.param('id'))
    return row ? c.json({ ...JSON.parse(String(row.meta)), events: JSON.parse(String(row.events)) })
      : c.json({ error: 'not_found' }, 404)
  })
  routes.delete('/:id', c => {
    const result = store().prepare('DELETE FROM copilot_v1 WHERE project=? AND id=?').run(projectId, c.req.param('id'))
    return result.changes ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404)
  })
  for (const path of ['/preview', '/']) {
    routes.post(path, async c => {
      if (!/^text\/plain(?:;|$)/i.test(c.req.header('Content-Type') ?? '')) return c.json({ error: 'unsupported_format' }, 415)
      const input = await c.req.arrayBuffer()
      if (input.byteLength > MAX_BYTES) return c.json({ error: 'too_large' }, 413)
      let parsed: ReturnType<typeof parseCopilot>
      try {
        parsed = parseCopilot(new TextDecoder('utf-8', { fatal: true }).decode(input))
      } catch (error) {
        return error instanceof Error && error.message === 'too_large'
          ? c.json({ error: 'too_large' }, 413) : c.json({ error: 'unsupported_format' }, 422)
      }
      const { events, ...info } = parsed
      const id = createHash('sha256').update(projectId).update('\0').update(new Uint8Array(input)).digest('hex')
      const meta = { ...info, id, count: events.length, importedAt: new Date().toISOString(), source: 'github-copilot-jsonl-v1' }
      if (path === '/preview') return c.json(meta)
      if (!await options.authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
      if (c.req.raw.signal.aborted || !options.available()) return c.json({ error: 'project_unavailable' }, 503)
      if (c.req.query('previewId') !== id) return c.json({ error: 'preview_changed' }, 409)
      const result = store().prepare('INSERT INTO copilot_v1 VALUES (?, ?, ?, ?) ON CONFLICT(project,id) DO NOTHING')
        .run(projectId, id, JSON.stringify(meta), JSON.stringify(events))
      if (result.changes) return c.json({ ...meta, duplicate: false })
      const row = store().prepare('SELECT meta FROM copilot_v1 WHERE project=? AND id=?').get(projectId, id)!
      return c.json({ ...JSON.parse(String(row.meta)), duplicate: true })
    })
  }
  app.route('/api/session-imports', routes)
  return () => db?.close()
}
