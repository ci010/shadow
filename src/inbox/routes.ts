import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { InboxStore } from './store.ts'

export function registerInbox(app: Hono, store: InboxStore, authorize: (req: Request) => boolean | Promise<boolean>) {
  app.use('/api/inbox/*', async (c, next) => {
    if (!await authorize(c.req.raw)) return c.json({ error: 'forbidden' }, 403)
    c.header('Cache-Control', 'private, no-store')
    await next()
  })
  app.get('/api/inbox', c => c.json({ threads: store.list() }))
  app.get('/api/inbox/:id', c => {
    const detail = store.get(c.req.param('id'))
    return detail ? c.json(detail) : c.notFound()
  })
  app.post('/api/inbox/:id/read', bodyLimit({ maxSize: 512 }), async c => {
    const body = await c.req.json().catch(() => null)
    if (typeof body?.lastId !== 'string') return c.json({ error: 'missing_last_id' }, 400)
    return c.json({ ok: store.markRead(c.req.param('id'), body.lastId) })
  })
  app.get('/api/inbox/:id/attachments/:key', c => {
    const { id, key } = c.req.param()
    const file = store.file(id, key)
    if (!file) return c.notFound()
    const { data } = file
    c.header('Content-Type', file.mime)
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Content-Security-Policy', "default-src 'none'; sandbox")
    c.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name.toWellFormed())}`)
    return c.body(new Uint8Array(data))
  })
}
