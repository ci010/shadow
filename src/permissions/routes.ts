import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { GatewayPlugin } from '../gateway/types.ts'
import type { PermissionBroker } from './broker.ts'
import type { RetainedCopies } from './copies.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const decision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('resolve'), id: z.string().uuid(), decision: z.enum(['allow', 'once', 'block', 'dismiss']) }).strict(),
  z.object({ action: z.literal('set'), key: digest, decision: z.enum(['allow', 'block', 'ask']) }).strict(),
  z.object({ action: z.literal('reset') }).strict(),
])
const deletion = z.object({ id: digest }).strict()

/** Owner controls only. Neither a Project tool nor a raw resource description
 * may mint a grant. The broker must know the exact prompt or settings key. */
export function permissionPlugin(broker: PermissionBroker, copies: RetainedCopies,
  authorize: (request: Request) => boolean | Promise<boolean>): GatewayPlugin {
  return app => {
    const base = '/api/permissions'
    app.use(`${base}/*`, async (c, next) => {
      c.header('Cache-Control', 'no-store')
      if (!await authorize(c.req.raw)) return c.json({ error: 'owner_required' }, 403)
      if (c.req.method === 'POST' && c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return c.json({ error: 'json_required' }, 415)
      }
      await next()
    }, bodyLimit({ maxSize: 2048 }))
    app.get(`${base}/pending`, c => c.json({ pending: broker.pending() }))
    app.get(base, async c => {
      try { return c.json(await broker.snapshot()) }
      catch { return c.json({ error: 'permission_store_unavailable' }, 503) }
    })
    app.post(base, async c => {
      const input = decision.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.json({ error: 'invalid_permission_action' }, 400)
      try {
        await broker.apply(input.data)
        return c.json(await broker.snapshot())
      } catch { return c.json({ error: 'permission_update_failed' }, 409) }
    })
    app.get(`${base}/copies`, async c => {
      try { return c.json({ copies: await copies.list() }) }
      catch { return c.json({ error: 'copy_list_unavailable' }, 503) }
    })
    app.post(`${base}/copies`, async c => {
      const input = deletion.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.json({ error: 'invalid_copy_id' }, 400)
      try {
        if (!await copies.remove(input.data.id)) return c.json({ error: 'copy_not_released' }, 409)
        return c.json({ copies: await copies.list() })
      } catch { return c.json({ error: 'copy_cleanup_failed' }, 409) }
    })
  }
}
