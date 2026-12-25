import { z } from 'zod'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteTimeline, readTimeline } from './timeline.ts'
import { deleteSource, pageForLine, readSource } from './source.ts'
import { SessionImportService, transaction, type ImportOptions, ImportFailure } from './service.ts'

const sourceHeader = z.object({
  sourceKey: z.string().min(1).max(512).regex(/^[^\/\\\x00-\x1f]+$/).refine(key => key !== '.' && key !== '..'),
  workspaceYaml: z.string().max(262144).optional(),
  metadataWarning: z.boolean().optional(),
}).strict()

const deviceLocation = z.object({ nodeId: z.string().min(1).max(512), path: z.string().max(4096) }).strict()
const deviceItem = deviceLocation.extend({ key: sourceHeader.shape.sourceKey, partial: z.boolean().optional(), workspace: z.boolean().optional() })
const deviceAction = z.discriminatedUnion('action', [
  deviceLocation.extend({ action: z.literal('scan') }),
  deviceItem.extend({ action: z.literal('preview') }),
  deviceItem.extend({ action: z.literal('import'), previewId: z.string().regex(/^[0-9a-f]{64}$/), folderId: z.string().min(1).max(512).optional() }),
])
function failure(c: Context, error: unknown) {
  return error instanceof ImportFailure ? c.json({ error: error.message }, error.status) : c.json({ error: 'source_read_failed' }, 500)
}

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

export function registerSessionImports(app: Hono, options: ImportOptions & {
  authorize: (request: Request) => boolean | Promise<boolean>
  service?: SessionImportService
}) {
  const service = options.service ?? new SessionImportService(options)
  const { projectId } = options
  const store = () => service.store()
  const routes = new Hono()
  routes.onError((error, c) => failure(c, error))
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (!await options.authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
    if (!projectId || c.req.header('X-Shadow-Import-Project') !== projectId) return c.json({ error: 'project_required' }, 400)
    if (!options.available()) return c.json({ error: 'project_unavailable' }, 503)
    return next()
  })
  if (service.projectId !== projectId) throw new Error('Import service Project mismatch')
  routes.get('/devices', c => c.json({ devices: service.devices() }))
  routes.post('/device', bodyLimit({ maxSize: 32 * 1024 }), async c => {
    const parsed = deviceAction.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_device_request' }, 400)
    const input = parsed.data
    const authorize = () => options.authorize(c.req.raw)
    const { signal } = c.req.raw
    try {
      if (!await authorize()) return c.json({ error: 'unauthorized' }, 401)
      if (input.action === 'scan') {
        const result = await service.scan(input.nodeId, input.path, signal)
        if (!await authorize() || !options.available()) return c.json({ error: 'unauthorized' }, 401)
        return c.json(result)
      }
      return c.json(await service.fromDevice(input.nodeId, input.path, input.key, signal,
        input.action === 'import' ? input : undefined, authorize, input))
    } catch (error) { return failure(c, error) }
  })
  routes.get('/:id/line', c => {
    const line = Number(c.req.query('line'))
    if (!Number.isSafeInteger(line) || line < 1) return c.json({ error: 'invalid_line' }, 400)
    const db = store(), id = c.req.param('id')
    const row = db.prepare('SELECT meta FROM copilot_v1 WHERE project=? AND id=?').get(projectId, id)
    if (!row || !(JSON.parse(String(row.meta)).sourceLines >= line)) return c.json({ error: 'not_found' }, 404)
    return c.json({ page: pageForLine(db, projectId, id, line) })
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
  routes.post('/:id/timeline', bodyLimit({ maxSize: 8192 }), async c => {
    const input = z.object({ page: z.number().int().positive().max(100_000_000), query: z.string().max(1024) })
      .strict().safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_page' }, 400)
    if (!await options.authorize(c.req.raw) || !options.available()) return c.json({ error: 'unauthorized' }, 403)
    const result = await readTimeline(store(), projectId, c.req.param('id'), input.data.page, input.data.query, c.req.raw.signal)
    if (!await options.authorize(c.req.raw) || !options.available()) return c.json({ error: 'unauthorized' }, 403)
    return result ? c.json(result) : c.json({ error: 'not_found' }, 404)
  })
  routes.get('/:id', async c => {
    const archive = await service.open(c.req.param('id'), c.req.raw.signal)
    if (!await options.authorize(c.req.raw) || !options.available()) return c.json({ error: 'unauthorized' }, 403)
    return archive ? c.json(archive) : c.json({ error: 'not_found' }, 404)
  })
  routes.delete('/:id', async c => {
    const database = store(), id = c.req.param('id')
    const result = await transaction(database, () => {
      deleteTimeline(database, projectId, id)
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
      try {
        const data = await service.ingest(input.stream, input.header, request.signal,
          path === '/preview' ? undefined : { previewId: c.req.query('previewId') ?? '', folderId: c.req.query('folderId') },
          () => options.authorize(request))
        return c.json(data)
      } catch (error) { return failure(c, error) }
    })
  }
  app.route('/api/session-imports', routes)
  return () => service.close()
}
