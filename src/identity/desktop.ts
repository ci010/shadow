import { bodyLimit } from 'hono/body-limit'
import type { GatewayPlugin } from '../gateway/types.ts'
import type { DirectDeviceUi } from '../cluster/direct-device-ui.ts'
import type { TeamStore } from './team-store.ts'
import type { Accounts } from './accounts.ts'
import type { MemberDevices, Principal } from './member-devices.ts'
import { grantTeamRequest, runTeam } from './team.ts'

export interface DesktopIdentity {
  team: TeamStore
  devices: MemberDevices
  accounts: Accounts
}

/** Mount after transport authentication and request rewriting. Never infer a
 * principal from a node name, a renderer header, a project or a browser grant. */
export function desktopIdentityPlugin(owner: (request: Request) => boolean | Promise<boolean>,
  direct: DirectDeviceUi, identity: DesktopIdentity): GatewayPlugin {
  return app => {
    const principal = async (request: Request): Promise<Principal | undefined> => {
      if (direct.hasCredential(request)) {
        const node = direct.admittedNode(request)
        return node && identity.devices.child(node)
      }
      if (await owner(request)) return identity.devices.main()
    }
    app.get('/api/team', async c => {
      c.header('Cache-Control', 'no-store')
      const actor = await principal(c.req.raw)
      if (!actor) return c.json({ error: 'unauthorized' }, 401)
      const { projects, profile, displayNames } = await identity.accounts.desktop('status', {}, actor) as Record<string, unknown>
      const main = actor.id === 'main'
      return c.json({ user: actor.user, projects, profile, displayNames, desktop: main ? 'main' : 'child',
        initialUser: identity.team.initial(), legacyOwner: identity.devices.legacyOwner(actor),
        ...(main && { portalUsers: identity.team.portalUsers(), legacyChildren: identity.devices.legacyChildren() }) })
    })
    app.post('/api/team/account/:action', bodyLimit({ maxSize: 4096 }), async c => {
      c.header('Cache-Control', 'no-store')
      const actor = await principal(c.req.raw)
      if (!actor || c.req.header('Content-Type') !== 'application/json') return c.json({ error: 'unauthorized' }, 401)
      try {
        const body = await c.req.json()
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
        return c.json(await identity.accounts.desktop(c.req.param('action'), body, actor))
      } catch { return c.json({ error: 'denied' }, 403) }
    })
    app.use('*', async (c, next) => {
      const request = c.req.raw
      const child = direct.hasCredential(request)
      // Local owner conversations keep platform approval semantics and existing
      // legacy attribution. Only preference routes require an explicit principal.
      if (!child && !/\/api\/(?:team\/state|sessions\/[^/]+\/read-through)$/.test(c.req.path)) return next()
      const actor = await principal(request)
      if (!actor) return child ? c.json({ error: 'unauthorized' }, 401) : next()
      grantTeamRequest(request, () => identity.devices.active(actor) && (!child || direct.authorize(request)))
      return runTeam(identity.team, actor.user, next)
    })
  }
}
