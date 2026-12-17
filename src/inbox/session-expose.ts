import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { ProjectScope } from '../projects/scope.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { Tool } from '../tools/tool.ts'
import { exposureStatus, type ExposureSource, type SessionSource } from './expose.ts'

const toggle = z.object({ exposed: z.boolean() }).strict()
const update = toggle.extend({ sessionId: z.string().startsWith('web:').max(1024) })

type Sessions = Pick<SessionManager, 'getSessionState' | 'setSessionExposure' | 'publishedSessions'>

/** Same operation for a local or delegated device UI. A tool never accepts a target session ID. */
export function registerSessionExposure(app: Hono, sessions: Sessions, source: SessionSource, scope: ProjectScope,
  authorize: (request: Request) => boolean | Promise<boolean>) {
  function exists(sessionId: string) {
    const state = sessions.getSessionState(sessionId)
    return state?.sessionId === sessionId && !state.retirement && state.projectId === scope.projectId && source.title(sessionId) !== undefined
  }
  app.get('/api/session-expose', async c => {
    if (!await authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 403)
    c.header('Cache-Control', 'no-store')
    const sessionId = c.req.query('sessionId')
    if (!sessionId || !exists(sessionId)) return c.json({ exposed: false })
    return c.json(exposureStatus(sessions.getSessionState(sessionId)?.exposureId))
  })
  app.put('/api/session-expose', bodyLimit({ maxSize: 4096 }), async c => {
    if (!await authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 403)
    const parsed = update.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_exposure' }, 400)
    const { sessionId, exposed } = parsed.data
    if (!exists(sessionId)) return c.json({ error: 'session_not_found' }, 404)
    return c.json(exposureStatus(await sessions.setSessionExposure(sessionId, exposed)))
  })
  const tool: Tool = {
    name: 'session_expose', supportsRemoteWorkdir: true, supportsLayerFSWorkdir: true,
    description: 'Enable or disable live read-only access to this Web session for all paired Shadows and local Projects. Use on user request only. Includes future messages and eligible attachments until disabled. No target session argument.',
    parameters: { type: 'object', properties: { exposed: { type: 'boolean' } }, required: ['exposed'], additionalProperties: false },
    async execute(args: Record<string, unknown>, context: ExecutionContext) {
      context.signal.throwIfAborted()
      const { exposed } = toggle.parse(args)
      if (context.projectId !== scope.projectId || !exists(context.sessionId) || context.recoveringToolCall) {
        throw new Error('Session exposure requires the current live Web conversation and cannot be replayed.')
      }
      return JSON.stringify(exposureStatus(await sessions.setSessionExposure(context.sessionId, exposed)))
    },
  }
  // A LAN request runs outside the Project that owns the remote caller's data.
  const exposureSource: ExposureSource = {
    published: scope.bind(() => sessions.publishedSessions()),
    title: scope.bind((id: string) => source.title(id)),
    read: scope.bind((id: string) => source.read(id)),
    attachment: scope.bind((id: string, key: string) => source.attachment(id, key)),
  }
  return { tool, exposureSource }
}
