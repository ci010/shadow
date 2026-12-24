import { teamActor } from '../identity/team.ts'
import { createSnapshotResponder } from '../shared/snapshot-server.ts'
import { keyedWork } from '../shared/snapshot-wire.ts'
import { isLightweightTopic, sessionTopicTitle, sessionTopicFocus, sessionTopicSequence } from '../sessions/lightweight-topic.ts'
import { OrganizationConflict } from './organization-controller.ts'
import { createHash, randomUUID } from 'node:crypto'
import { attentionMemberLimit, attentionSchema, type AttentionSnapshot } from './attention.ts'
import type { ProjectFocusSnapshot } from './focus-contract.ts'
import { sourceIdentity } from './presentation-contract.ts'
import { OrganizationOutputError } from './organization-output.ts'
import { z } from 'zod'
import { physicalSessionId } from '../sessions/session-identity.ts'
import type { GatewayPlugin } from '../gateway/types.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { workKeySchema } from '../initiatives/work-key.ts'
import { WorkConflict } from '../initiatives/work-contract.ts'
import { FolderError } from '../folders/registry.ts'
import { projectWorkOverviewSchema, projectWorkLiveOverviewSchema, visibleProjectFocus, type ProjectWorkOverview, type ProjectWorkItem } from './work-overview.ts'

const evidenceTime = z.string().max(40).datetime({ offset: true })

/** Only persisted, cited human participation. Not a last-activity or completion signal. */
function projectAttention(focus: ProjectFocusSnapshot | undefined, linked: ReadonlySet<string>): AttentionSnapshot {
  if (!focus?.evidence?.length) return { directions: [] }
  const times = new Map<string, string>()
  for (const source of focus.evidence) {
    if (source.kind !== 'human' || !source.at || !evidenceTime.safeParse(source.at).success) continue
    const ms = Date.parse(source.at)
    if (!Number.isFinite(ms)) continue
    const at = new Date(ms).toISOString()
    if (at.length === 24) times.set(sourceIdentity(source), at)
  }

  // The store validates unique group ownership and bounded acyclic parent chains.
  const { groups, hierarchy } = focus.result
  // Retained shared cards can still cite a former member after delta placement.
  // Keep those citations for provenance, not as membership in the old direction.
  const standalone = new Map(groups.flatMap(group => group.topicKeys.flatMap(key =>
    key.startsWith('session:') && !linked.has(key.slice(8)) ? [[key.slice(8), group] as const] : [])))
  const nodes = new Map(hierarchy?.map(node => [node.id, node]))
  const roots = new Map<number, NonNullable<typeof hierarchy>[number]>()
  for (const node of nodes.values()) {
    let root = node
    while (root.parentId) root = nodes.get(root.parentId)!
    for (const index of node.groupIndexes) roots.set(index, root)
  }
  type Participation = { at: string; dates: Set<string> }
  const buckets = new Map<string, { title: string; purpose: string; sessions: Map<string, Participation> }>()
  for (const [index, group] of groups.entries()) {
    const root = roots.get(index)
    // Legacy, unkeyed groups use membership, never array position or raw topic keys on the wire.
    const key = root ? ['root', root.id] : group.id ? ['group', group.id] : ['topics', ...[...group.topicKeys].sort()]
    const id = createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24)
    let bucket = buckets.get(id)
    if (!bucket) {
      bucket = { title: root?.title ?? group.category, purpose: root?.purpose ?? group.purpose, sessions: new Map() }
      buckets.set(id, bucket)
    }
    // Linking a standalone chat to Work invalidates its former independent placement,
    // not the evidence on a card that belongs to the new Work itself.
    const obsolete = new Set(group.topicKeys.filter(key => key.startsWith('session:') && linked.has(key.slice(8))).map(key => key.slice(8)))
    if (obsolete.size === group.topicKeys.length) continue
    for (const card of group.cards ?? []) {
      if (card.state === 'deferred' || card.state === 'abandoned') continue
      for (const ref of card.sources) {
        const current = standalone.get(ref.sessionId)
        if (obsolete.has(ref.sessionId) || (current && current !== group)) continue
        const at = times.get(sourceIdentity(ref))
        if (!at) continue
        const member = bucket.sessions.get(ref.sessionId) ?? { at, dates: new Set<string>() }
        if (member.at < at) member.at = at
        member.dates.add(at.slice(0, 10)) // UTC calendar days across all descendants
        bucket.sessions.set(ref.sessionId, member)
      }
    }
  }
  const directions: AttentionSnapshot['directions'] = []
  let remaining = attentionMemberLimit
  for (const [id, { title, purpose, sessions }] of buckets) {
    if (!sessions.size) continue
    const members = Array.from(sessions, ([sessionId, { at, dates }]) => ({ sessionId, at, days: dates.size }))
      .sort((a, b) => b.at.localeCompare(a.at)).slice(0, remaining)
    directions.push({ id, title, purpose, members })
    remaining -= members.length
    if (!remaining) break
  }
  return attentionSchema.parse({ directions })
}

export const humanWorkActionSchema = z.object({
  action: z.enum(['create', 'update', 'assign', 'review']),
  key: workKeySchema.optional(), version: z.number().int().positive().optional(), data: z.unknown().optional(),
}).strict()

export async function applyHumanWorkAction(sessions: SessionManager, body: z.infer<typeof humanWorkActionSchema>, signal: AbortSignal) {
  const alignment = sessions.alignment
  if (!alignment) throw new WorkConflict('Work is unavailable.')
  signal.throwIfAborted()
  if (body.action === 'create') {
    await alignment.execute({ kind: 'user' }, 'create', undefined, undefined, body.data, signal)
    return
  }
  if (!body.key || body.version === undefined) throw new WorkConflict('Provide the current note key and version.')
  if (body.action === 'update') await alignment.editNote({ kind: 'user' }, body.key, body.version, body.data, signal)
  else if (body.action === 'assign') {
    const data = z.object({ assignee: z.string().min(1).max(512).nullable() }).strict().parse(body.data)
    await alignment.assignNote({ kind: 'user' }, body.key, body.version, data.assignee, signal)
  } else {
    const data = z.object({ conclusion: z.string().trim().min(1).max(2000) }).strict().parse(body.data)
    await alignment.reviewNote({ kind: 'user' }, body.key, body.version, data.conclusion, signal)
  }
}

export async function projectWorkOverview(sessions: SessionManager, github: Record<string, ProjectWorkItem['github']> = {}, organization?: ProjectWorkOverview['organization']): Promise<ProjectWorkOverview> {
  const alignment = sessions.alignment
  if (!alignment) throw new WorkConflict('Work is unavailable.')
  const states = (await sessions.listHistoryStates()).filter(state => isLightweightTopic(state) || state.mode === 'task')
  const records = alignment.store.workRecords()
  const overview = projectWorkOverviewSchema.parse({
    organization,
    focus: alignment.store.projectFocus(),
    items: records.map(record => {
      const authority = alignment.store.workAuthority(record.key)
      const contextChanged = alignment.contextChanged(record)
      return {
        key: record.key, title: record.title,
        revision: record.revision, sequence: record.sequence, status: record.status,
        blockedReason: record.blockedReason ?? null,
        parentKey: record.parentKey ?? null, dependencies: record.dependencies,
        manager: authority.manager, assignee: authority.executor,
        changedAt: record.changedAt,
        definition: record.definition, origin: record.origin,
        kind: record.kind, summary: record.summary, artifacts: record.artifacts, basis: record.basis, contextAssessment: contextChanged ? undefined : record.contextAssessment, contextChanged,
        github: github[record.key],
        observation: record.observation,

      }
    }),
    sessions: states.map(state => {
      const full = state
      const temporary = state.mode === 'task' || state.mode === 'call'
      const workKeys = alignment.store.workSessionKeys(state.sessionId, records).filter(key => records.some(record => record.key === key))
      const observed = records.find(record => record.observation?.sessionId === state.sessionId)
      return { sessionId: state.sessionId, title: sessionTopicTitle(state),
        topic: sessionTopicTitle(state), focus: state.focus,
        description: temporary ? state.description : undefined, completed: state.completed ?? false, topicSequence: sessionTopicSequence(state), workKeys,
        assignable: !temporary, parentSessionId: full?.parentSessionId ?? null, lastActivityAt: state.lastActivityAt,
        workKey: workKeys[0] ?? observed?.key,
        activity: sessions.inputs.get(state.sessionId) ? 'waiting'
          : sessions.isWaitingForCall(state.sessionId) ? 'waiting-for-call'
          : temporary && full?.executionStatus && full.executionStatus !== 'running' ? full.executionStatus
          : sessions.getActiveSession(state.sessionId)?.phase ?? (temporary ? full?.executionStatus : undefined) ?? 'inactive',
      }
    }),
    requests: states.flatMap(state => {
      const request = sessions.inputs.get(state.sessionId)
      return request ? [{
        id: request.id, sessionId: state.sessionId, kind: 'input' as const,
        question: request.question, recipient: request.recipient.kind,
        context: request.workContext,
        workKeys: request.workContext ? request.workContext.path.map(node => node.key) : [],
      }] : []
    }),
    effects: alignment.store.workEffects().map(effect => ({
      id: effect.id, sessionId: effect.sessionId, tool: effect.tool, status: effect.status,
      workKeys: effect.stamps.map(stamp => stamp.key),
    })),
  })
  return { ...overview, focus: visibleProjectFocus(overview) }
}

export function projectWorkPlugin(sessions: SessionManager, authorize: (request: Request) => boolean | Promise<boolean>,
  github: () => Record<string, ProjectWorkItem['github']> = () => ({}),
  organization?: () => ProjectWorkOverview['organization'],
  organize?: (signal: AbortSignal, mode?: "full"|"delta") => Promise<void>): GatewayPlugin {
  const respond = createSnapshotResponder()
  return app => {
    const diagnostics = new WeakMap<Request, string>()
    app.use('/api/work/organize', async (c, next) => {
      const correlationId = randomUUID()
      diagnostics.set(c.req.raw, correlationId)
      c.header('X-Correlation-ID', correlationId)
      c.header('Cache-Control', 'no-store')
      const fail = (code: string, stage: string, status: 401 | 501 | 502) => {
        console.error('[work-organization]', { correlationId, stage, code })
        return c.json({ error: code, stage, correlationId }, status)
      }
      console.info('[work-organization]', { correlationId, stage: 'request', code: 'organization_received' })
      try {
        if (!await authorize(c.req.raw)) return fail('unauthorized', 'authorization', 401)
      } catch { return fail('organization_authorization_failed', 'authorization', 502) }
      if (!sessions.alignment) return fail('work_unavailable', 'availability', 501)
      return next()
    })
    app.use('/api/work', async (c, next) => {
      c.header('Cache-Control', 'no-store')
      if (!diagnostics.has(c.req.raw) && !await authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
      if (!sessions.alignment) return c.json({ error: 'work_unavailable' }, 501)
      return next()
    })
    app.use('/api/work/*', async (c, next) => {
      c.header('Cache-Control', 'no-store')
      if (!diagnostics.has(c.req.raw) && !await authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
      if (!sessions.alignment) return c.json({ error: 'work_unavailable' }, 501)
      return next()
    })
    app.get('/api/work', async c => {
      const value = await projectWorkOverview(sessions, github(), organization?.())
      return c.json(c.req.query('transport') === 'snapshot-v1' ? respond(keyedWork(projectWorkLiveOverviewSchema.parse(value)), c.req.query('since')) : value)
    })
    app.get('/api/work/attention', c => {
      const store = sessions.alignment!.store
      const focus = store.projectFocus()
      const standalone = focus?.sources.flatMap(s => s.key.startsWith('session:') ? [s.key.slice(8)] : []) ?? []
      return c.json(projectAttention(focus, standalone.length ? store.associatedTopicSessions(standalone) : new Set()))
    })
    // Historical decisions are read on expansion, not on every live overview refresh.
    app.get('/api/work-history', async c => {
      if (!diagnostics.has(c.req.raw) && !await authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
      c.header('Cache-Control', 'no-store')
      const sessionId = c.req.query('sessionId')
      const state = sessionId ? sessions.getSessionState(sessionId) : null
      if (!state) return c.json({ error: 'session_not_found' }, 404)
      return c.json({ records: [], errors: [], truncated: false })
    })
    app.post('/api/work/organize', async c => {
      const correlationId = diagnostics.get(c.req.raw)!
      const diagnostic = (stage: string, code: string) => ({ correlationId, stage, code })
      if (!organize) {
        console.error('[work-organization]', diagnostic('availability', 'organization_unavailable'))
        return c.json({ error: 'organization_unavailable', stage: 'availability', correlationId }, 501)
      }
      let mode: "full"|"delta" = "full"
      try { mode = z.object({mode:z.enum(["full","delta"]).default("full")}).strict().parse(await c.req.json()).mode }
      catch {
        console.error('[work-organization]', diagnostic('validation', 'invalid_request'))
        return c.json({ error: 'invalid_request', stage: 'validation', correlationId, message: 'Send {mode: full|delta}, or an empty JSON object for full.' }, 400)
      }
      let stage = 'organization'
      try {
        console.info('[work-organization]', diagnostic(stage, 'organization_started'))
        await organize(c.req.raw.signal,mode)
        stage = 'overview'
        const overview = await projectWorkOverview(sessions, github(), organization?.())
        console.info('[work-organization]', diagnostic('complete', 'organization_succeeded'))
        return c.json(overview)
      } catch (error) {
        if (error instanceof WorkConflict) {
          const code = error instanceof OrganizationConflict ? error.code : 'work_conflict'
          console.error('[work-organization]', diagnostic(stage, code))
          return c.json({ error: code, stage, correlationId, message: 'Organization is unavailable, already queued, or has no recorded topics. Previously saved results and valid partial patches were kept.' }, 409)
        }
        const code = stage === 'overview' ? 'organization_refresh_failed'
          : error instanceof OrganizationOutputError ? error.code
          : c.req.raw.signal.aborted || error instanceof Error && error.name === 'TimeoutError' ? 'organization_cancelled'
          : 'organization_failed'
        // Never log provider messages, JSON output, Zod values or conversation evidence.
        console.error('[work-organization]', diagnostic(stage, code))
        return c.json({ error: code, stage, correlationId, message: stage === 'overview'
          ? 'Organization finished, but the overview could not be loaded. Refresh the page.'
          : 'Organization could not finish. Previous results were kept.' }, 502)
      }
    })
    // Browser PIN, launch credential and paired devices all authenticate the same
    // existing human principal used by WebChannel presence/chat, not separate accounts.
    // Never derive identity from body/query/header input or cache it in live Work state.
    const completionPrincipal = () => teamActor() ? `team:${teamActor()}` : 'web:web-user'
    app.get('/api/work/completions', c => c.json({ items: sessions.alignment!.store.workCompletions(completionPrincipal()) }))
    app.post('/api/work/completions', async c => {
      try {
        return c.json({ items: sessions.alignment!.store.markWorkCompletionsRead(completionPrincipal(), await c.req.json()) })
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError) {
          return c.json({ error: 'invalid_request' }, 400)
        }
        throw error
      }
    })
    app.get('/api/work/:key', c => {
      const key = c.req.param('key')
      if (!sessions.alignment!.store.workRecords().some(record => record.key === key)) return c.json({ error: 'work_not_found' }, 404)
      return c.json(sessions.alignment!.inspect(key, c.req.query('history') === '1'))
    })
    app.post('/api/work/:key', async c => {
      const key = c.req.param('key')
      if (!sessions.alignment!.store.workRecords().some(record => record.key === key)) return c.json({ error: 'work_not_found' }, 404)
      try {
        const body = humanWorkActionSchema.parse(await c.req.json())
        if (body.action === 'create' || body.key !== key) return c.json({ error: 'invalid_request', message: 'Use the exact existing work key.' }, 400)
        await applyHumanWorkAction(sessions, body, c.req.raw.signal)
        return c.json(sessions.alignment!.inspect(key))
      } catch (error) {
        if (error instanceof FolderError) return c.json({ error: error.code, message: error.message }, error.status)
        if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError) {
          return c.json({ error: 'invalid_request', message: error.message }, 400)
        }
        if (error instanceof WorkConflict) return c.json({ error: 'work_conflict', message: error.message }, 409)
        throw error
      }
    })
  }
}
