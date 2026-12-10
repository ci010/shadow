import { z } from 'zod'
import type { GatewayPlugin } from '../gateway/types.ts'
import type { AppProviderConfigStore } from '../projects/config-store.ts'
import { ModelDefaultsPatchSchema } from './model-defaults.ts'

const ProviderDisabledPatchSchema = z.object({
  disabled: z.boolean(),
}).strict()

export function appModelDefaultsPlugin(store: AppProviderConfigStore): GatewayPlugin {
  return app => {
    app.get('/api/app/model-defaults', async c => {
      c.header('Cache-Control', 'no-store')
      return c.json(await store.modelDefaults())
    })
    app.patch('/api/app/model-defaults', async c => {
      c.header('Cache-Control', 'no-store')
      let body: unknown
      try { body = await c.req.json() }
      catch { return c.json({ error: 'invalid_json' }, 400) }
      const patch = ModelDefaultsPatchSchema.safeParse(body)
      if (!patch.success) return c.json({ error: 'invalid_model_defaults' }, 400)
      try {
        await store.updateModelDefaults(patch.data, c.req.raw.signal)
        return c.json(await store.modelDefaults())
      } catch {
        console.error('[config] App model defaults could not be saved or activated')
        return c.json({ error: 'configuration_update_failed' }, 500)
      }
    })
    app.get('/api/app/providers-availability', async c => {
      c.header('Cache-Control', 'no-store')
      return c.json(await store.providerAvailability())
    })
    app.patch('/api/app/providers-availability/:id', async c => {
      c.header('Cache-Control', 'no-store')
      let body: unknown
      try { body = await c.req.json() }
      catch { return c.json({ error: 'invalid_json' }, 400) }
      const patch = ProviderDisabledPatchSchema.safeParse(body)
      if (!patch.success) return c.json({ error: 'invalid_provider_availability' }, 400)
      try {
        await store.updateProviderDisabled(c.req.param('id'), patch.data.disabled, c.req.raw.signal)
        return c.json(await store.providerAvailability())
      } catch (error) {
        if (error instanceof Error && error.message === 'provider_not_found') {
          return c.json({ error: 'provider_not_found' }, 404)
        }
        console.error('[config] Provider availability could not be saved or activated')
        return c.json({ error: 'configuration_update_failed' }, 500)
      }
    })
  }
}
