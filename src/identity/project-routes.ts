import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { SessionManager } from '../sessions/session-manager.ts'
import { parseFinalReplyTimes } from '../sessions/session-store.ts'
import { authorizedTeamRequest, teamAccess } from './team.ts'

export function registerTeamProject(app: Hono, sessions: Pick<SessionManager, 'readSessionState'>, project: string) {
  app.get('/api/team/state', c => {
    const auth = teamAccess()
    if (!auth || !authorizedTeamRequest(c.req.raw)) return c.notFound()
    return c.json(auth.store.state(project, auth.user))
  })
  app.post('/api/team/state', bodyLimit({ maxSize: 4096 }), async c => {
    const auth = teamAccess()
    if (!auth || !authorizedTeamRequest(c.req.raw)) return c.notFound()
    const data = await c.req.json().catch(() => null)
    if (typeof data?.sessionId !== 'string' || data.sessionId.length > 512) return c.json({ error: 'invalid_state' }, 400)
    const state = await sessions.readSessionState(data.sessionId)
    if (!state || state.sessionId !== data.sessionId) return c.notFound()
    try { auth.store.update(project, auth.user, data) }
    catch { return c.json({ error: 'invalid_state' }, 400) }
    return c.json({})
  })
  // The existing web_read_through table belongs to the desktop. Don't broadcast a
  // member's progress through the shared Project inventory or mutate that table.
  app.post('/api/sessions/:key/read-through', async (c, next) => {
    const auth = teamAccess()
    if (!auth) return next()
    if (!authorizedTeamRequest(c.req.raw)) return c.notFound()
    const state = await sessions.readSessionState(c.req.param('key'))
    if (!state) return c.notFound()
    const at = (await c.req.json().catch(() => null))?.readThrough
    if (typeof at !== 'string' || !parseFinalReplyTimes(state.finalReplyTimes)?.includes(at)) return c.json({ error: 'invalid_read_through' }, 400)
    const sessionId = state.sessionId
    const readAt = Math.max(Date.parse(at), auth.store.state(project, auth.user).personal[sessionId]?.readAt ?? 0)
    auth.store.update(project, auth.user, { sessionId, readAt })
    return c.json({ readThrough: new Date(readAt).toISOString() })
  })
}
