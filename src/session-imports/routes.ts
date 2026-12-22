import { z } from 'zod'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { projectDataPaths } from '../utils/data-paths.ts'
import { deleteSource, initSource, readSource, stageSource } from './source.ts'

function transaction<T>(db: DatabaseSync, write: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const sourceHeader = z.object({
  sourceKey: z.string().min(1).max(512).regex(/^[^\/\\\x00-\x1f]+$/).refine(key => key !== '.' && key !== '..'),
  workspaceYaml: z.string().max(262144).optional(),
  metadataWarning: z.boolean().optional(),
}).strict()

// Bounded JSON header + original bytes. No paths/YAML in URLs or multipart buffering.
async function directoryInput(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error('missing_header')
      const end = value.indexOf(10)
      const part = end < 0 ? value : value.subarray(0, end)
      size += part.length
      if (size > 2 * 1024 * 1024) throw new Error('invalid_header')
      chunks.push(part)
      if (end < 0) continue
      const header = sourceHeader.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))))
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { if (end + 1 < value.length) controller.enqueue(value.subarray(end + 1)) },
        async pull(controller) {
          const next = await reader.read()
          if (next.done) controller.close()
          else controller.enqueue(next.value)
        },
        cancel: reason => reader.cancel(reason),
      })
      return { header, stream }
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
}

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
    initSource(db)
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
  hasFolder?: (id: string) => boolean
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
  routes.get('/:id/source', c => {
    const page = Number(c.req.query('page'))
    if (!Number.isSafeInteger(page) || page < 1) return c.json({ error: 'invalid_page' }, 400)
    const result = readSource(store(), projectId, c.req.param('id'), page)
    return result ? c.json(result) : c.json({ error: 'not_found' }, 404)
  })
  routes.patch('/:id/workspace', bodyLimit({ maxSize: 2048 }), async c => {
    const body = z.object({ folderId: z.string().min(1).max(512).nullable() }).strict().safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'invalid_mapping' }, 400)
    if (!await options.authorize(c.req.raw) || !options.available()) return c.json({ error: 'unauthorized' }, 403)
    const { folderId } = body.data
    if (folderId && !options.hasFolder?.(folderId)) return c.json({ error: 'workspace_unavailable' }, 409)
    const database = store(), id = c.req.param('id')
    const row = database.prepare('SELECT meta FROM copilot_v1 WHERE project=? AND id=?').get(projectId, id)
    if (!row) return c.json({ error: 'not_found' }, 404)
    const meta = { ...JSON.parse(String(row.meta)), folderId: folderId ?? undefined }
    database.prepare('UPDATE copilot_v1 SET meta=? WHERE project=? AND id=?').run(JSON.stringify(meta), projectId, id)
    return c.json(meta)
  })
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
    const database = store(), id = c.req.param('id')
    const result = transaction(database, () => {
      deleteSource(database, projectId, id)
      return database.prepare('DELETE FROM copilot_v1 WHERE project=? AND id=?').run(projectId, id)
    })
    return result.changes ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404)
  })
  for (const path of ['/preview', '/']) {
    routes.post(path, async c => {
      const request = c.req.raw
      const type = request.headers.get('Content-Type')?.split(';')[0].toLowerCase()
      if (!request.body || (type !== 'text/plain' && type !== 'application/x-shadow-copilot')) return c.json({ error: 'unsupported_format' }, 415)
      const input = type === 'text/plain' ? { stream: request.body, header: undefined } : await directoryInput(request.body).catch(() => null)
      if (!input) return c.json({ error: 'invalid_header' }, 400)
      let staged: Awaited<ReturnType<typeof stageSource>>
      try {
        staged = await stageSource(options.home, projectId, input.stream, { ...input.header, signal: request.signal })
      } catch (error) {
        const code = error instanceof Error ? error.message : ''
        if (code === 'unsupported_format') return c.json({ error: code }, 422)
        if (code === 'too_large') return c.json({ error: code }, 413)
        return c.json({ error: 'source_read_failed' }, 500)
      }
      try {
        const { id, info, projection: { events, ...projection } } = staged
        if (!info.sourceBytes || (!input.header && info.rawOnly && !events.length)) return c.json({ error: 'unsupported_format' }, 422)
        const folderId = c.req.query('folderId')
        const meta = { ...projection, ...info, ...(input.header?.metadataWarning ? { metadataWarning: true } : {}),
          id, folderId, count: events.length, importedAt: new Date().toISOString(), source: 'github-copilot-jsonl-v2' }
        if (path === '/preview') return c.json(meta)
        if (!await options.authorize(request)) return c.json({ error: 'unauthorized' }, 401)
        if (request.signal.aborted || !options.available()) return c.json({ error: 'project_unavailable' }, 503)
        if (c.req.query('previewId') !== id) return c.json({ error: 'preview_changed' }, 409)
        if (folderId !== undefined && (!folderId || !options.hasFolder?.(folderId))) return c.json({ error: 'workspace_unavailable' }, 409)
        const database = store()
        const saved = transaction(database, () => {
          const row = database.prepare('SELECT meta FROM copilot_v1 WHERE project=? AND id=?').get(projectId, id)
          const prior = row && JSON.parse(String(row.meta))
          if (prior?.rawHash) return { ...prior, duplicate: true }
          // Selecting the exact single file upgrades pre-v2 archives in place.
          const entry = prior ? { ...meta, importedAt: prior.importedAt, folderId: prior.folderId ?? folderId } : meta
          database.prepare('INSERT INTO copilot_v1 VALUES (?, ?, ?, ?) ON CONFLICT(project,id) DO UPDATE SET meta=excluded.meta, events=excluded.events')
            .run(projectId, id, JSON.stringify(entry), JSON.stringify(events))
          staged.persist(database)
          return { ...entry, duplicate: !!prior }
        })
        return c.json(saved)
      } finally { staged.dispose() }
    })
  }
  app.route('/api/session-imports', routes)
  return () => db?.close()
}
