import { createHash } from 'node:crypto'
import { bodyLimit } from 'hono/body-limit'
import type { Context, MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { independentScheduleLocality } from '../cron/schedule-owner.ts'
import type { GatewayPlugin } from '../gateway/types.ts'
import { AutomationReplyLedger } from './automation-reply-ledger.ts'
import { eligiblePublication, publicationSnapshot, ReplyError } from './automation-reply-source.ts'
import { isOwnerSession } from './owner-policy.ts'
import type { SessionManager } from './session-manager.ts'
import type { SessionState } from './session-store.ts'

interface Options {
  projectId: string
  sessions: SessionManager
  databasePath: string
  authorize(request: Request): boolean | Promise<boolean>
  requireWorkspace(folderId: string, signal: AbortSignal): Promise<unknown>
  changed(sessionId: string): void
  clientDeviceName?(request: Request): string | undefined
}
const runKey = z.string().regex(/^cron:[\w-]{1,128}$/)
const requestSchema = z.object({
  runSessionId: runKey, requestId: z.string().uuid().toLowerCase(),
  message: z.string().max(16_000).refine(value => !!value.trim()), recreate: z.literal(true).optional(),
}).strict()
type Send = z.infer<typeof requestSchema>
type Binding = NonNullable<ReturnType<AutomationReplyLedger['binding']>>

function location(state: SessionState) {
  try { return independentScheduleLocality({ folderId: state.folderId, workdir: state.workdir }) }
  catch { throw new ReplyError(409, 'workspace_unavailable') }
}

/** One runtime owns this Project. Serialize only operations on the same result;
 * SQLite guards the durable binding and each independent send intent. */
export function automationRepliesPlugin(options: Options) {
  const { projectId, sessions } = options
  const ledger = new AutomationReplyLedger(options.databasePath, projectId, id => sessions.getSessionState(id))
  const lanes = new Map<string, Promise<unknown>>()
  async function serial<T>(run: string, task: () => Promise<T>): Promise<T> {
    const result = (lanes.get(run) ?? Promise.resolve()).then(task, task)
    lanes.set(run, result)
    try { return await result } finally { if (lanes.get(run) === result) lanes.delete(run) }
  }
  async function authorize(request: Request) {
    if (projectId !== sessions.projectId || !await options.authorize(request)) throw new ReplyError(403, 'forbidden')
  }
  async function readPublication(run: string, binding?: Binding) {
    const state = await sessions.readSessionState(run)
    if (!state) return null
    const ref = eligiblePublication(state, run, projectId)
    if (!ref && !binding) return null
    if (!ref || binding && (binding.job !== ref.jobId || binding.published !== ref.publishedAt)) {
      throw new ReplyError(404, 'result_unavailable')
    }
    try { await sessions.assertHistoricalFolderAccess(run) }
    catch { throw new ReplyError(403, 'forbidden') }
    return state
  }
  async function destination(binding: Binding) {
    const { target, run } = binding
    const state = sessions.getSessionState(target)
    if (!state) {
      if (await sessions.readConversationArchive(target)) return 'archived' as const
      return 'deleted' as const
    }
    if (!isOwnerSession(state, projectId) || state.sessionId !== target || state.automationReplyTo !== run
      || state.automaticWork || state.channelBoundary || state.serviceGeneration || state.createdBySessionId
      || sessions.isManagedConversation(target)) throw new ReplyError(403, 'forbidden')
    try { sessions.assertFolderAccess(target) } catch { throw new ReplyError(403, 'forbidden') }
    return state.retirement ? 'archived' as const : state
  }
  async function reconcile(binding: Binding) {
    const pending = ledger.pending(binding.target)
    let confirmed = ledger.recorded(binding.target)
    let deliveryUnknown = false
    for (const { request, digest } of pending) {
      const evidence = await sessions.automationReplyEvidence(binding.target, binding.run, request, digest)
        .catch(() => 'unknown' as const)
      if (evidence === 'recorded') ledger.confirm(request, 'recorded')
      if (evidence === 'unknown') deliveryUnknown = true
      else confirmed = true
    }
    return { confirmed, deliveryUnknown }
  }
  async function lookup(id: string) {
    const fromResult = runKey.safeParse(id).success
    const run = fromResult ? id : sessions.getSessionState(id)?.automationReplyTo
    if (!run) return { discussion: null }
    const binding = ledger.binding(run)
    if (!fromResult && binding?.target !== id) return { discussion: null }
    const state = await readPublication(run, binding)
    if (!state && fromResult) return { discussion: null }
    // The attention sidebar retains only the newest 100 publications per job.
    // A deep link to a previous one must not depend on that unread window.
    const ref = state?.automation
    const timedOut = ref?.attentionFailure === 'timeout'
    const publication = fromResult && ref ? { runId: ref.runId, jobId: ref.jobId, startedAt: ref.startedAt,
      publishedAt: ref.attentionAt, status: timedOut ? 'failed' : state?.executionStatus, timedOut } : undefined
    if (!binding?.created) return { discussion: null, publication }
    const current = await destination(binding)
    if (typeof current === 'string') return { discussion: null, publication, [current]: true }
    const { confirmed, deliveryUnknown } = await reconcile(binding)
    if (!confirmed && !deliveryUnknown) return { discussion: null, publication }
    const title = current.topic || current.name || binding.target
    if (!state) return { discussion: { projectId, runSessionId: run, jobId: binding.job, publishedAt: binding.published,
      jobName: '', excerpt: '', sessionId: binding.target, title, sourceMissing: true }, deliveryUnknown }
    const { source, excerpt } = await publicationSnapshot(sessions, state, projectId)
    return { discussion: { ...source, excerpt, sessionId: binding.target, title }, publication, deliveryUnknown }
  }
  async function send({ runSessionId: run, requestId, message, recreate }: Send, request: Request) {
    const digest = createHash('sha256').update(JSON.stringify([run, message])).digest('hex')
    let binding = ledger.binding(run)
    const prior = ledger.intent(requestId)
    if (prior && (prior.run !== run || prior.digest !== digest || prior.target !== binding?.target)) {
      throw new ReplyError(409, 'request_conflict')
    }
    const state = await readPublication(run, binding)
    if (!state) throw new ReplyError(404, 'result_unavailable')
    const { source, excerpt, background } = await publicationSnapshot(sessions, state, projectId)
    const scope = location(state)
    let current = binding && await destination(binding)
    if (binding?.created && typeof current === 'string' && (!recreate || prior)) {
      throw new ReplyError(409, `discussion_${current}`)
    }
    if (binding && prior && current && typeof current !== 'string') {
      // A response may have been lost after enqueue, or a restart may have
      // interrupted a not-yet-durable queue. Never infer non-delivery from absence.
      if (prior.status !== 'recorded') {
        const evidence = await sessions.automationReplyEvidence(binding.target, run, requestId, digest)
          .catch(() => 'unknown' as const)
        if (evidence === 'unknown') throw new ReplyError(409, 'delivery_unknown')
        if (evidence === 'recorded') ledger.confirm(requestId, 'recorded')
      }
      return { discussion: { ...source, excerpt, sessionId: binding.target, title: current.topic || current.name || source.jobName } }
    }
    if (prior) throw new ReplyError(409, 'delivery_unknown')
    if (scope.folderId) {
      try { await options.requireWorkspace(scope.folderId, request.signal) }
      catch { throw new ReplyError(409, 'workspace_unavailable') }
    }
    await authorize(request)
    request.signal.throwIfAborted()
    if (binding?.created && typeof current === 'string') {
      // Keep the old tombstone until the replacement session actually exists.
      binding = ledger.reserve(run, source.jobId, source.publishedAt, binding.target)
      current = await destination(binding)
    }
    binding ??= ledger.reserve(run, source.jobId, source.publishedAt)
    const { target } = binding
    if (!binding.created && (!current || current === 'deleted')) {
      const topic = (source.jobName || 'Automation').replace(/\s+/g, ' ').slice(0, 90).toWellFormed() + ' · ' + source.publishedAt.slice(0, 16).replace('T', ' ') + ' UTC'
      await sessions.buildSession(target, undefined, {
        mode: 'session', parentSessionId: null, topic, automationReplyTo: run, automationBackground: background,
        folderId: scope.folderId, workdir: scope.workdir,
      })
    }
    current = await destination(binding)
    if (typeof current === 'string') throw new ReplyError(409, `discussion_${current}`)
    if (!binding.created) ledger.created(target)
    const dest = location(current)
    if (dest.folderId !== scope.folderId || dest.workdir?.nodeId !== scope.workdir?.nodeId
      || dest.workdir?.workdirId !== scope.workdir?.workdirId) throw new ReplyError(409, 'workspace_unavailable')
    await authorize(request)
    request.signal.throwIfAborted()
    const chatId = target.slice(4)
    const clientDeviceName = options.clientDeviceName?.(request)
    if (!ledger.begin(requestId, run, target, digest)) throw new ReplyError(409, 'request_conflict')
    // deliver() resolves on synchronous mailbox admission. The caller's HTTP
    // signal must no longer cancel delivery once this boundary has been crossed.
    const receipt = await sessions.deliver(target, {
      kind: 'message', id: requestId, timestamp: new Date().toISOString(), policy: 'queue', content: message,
      automationReplyTo: run,
      source: { kind: 'user', sender: { channel: 'web', chatId, senderId: 'web-user', senderName: 'web-user',
        messageId: requestId, platformMessageId: requestId, admin: true, clientDeviceName } },
      replyTo: { channel: 'web', chatId, platformMessageId: requestId },
    }).catch(() => {
      ledger.rejected(requestId)
      throw new ReplyError(503, 'admission_failed')
    })
    if (receipt.sessionId !== target || receipt.inputId !== requestId || receipt.status !== 'accepted' || receipt.disposition) {
      throw new ReplyError(409, 'delivery_unknown')
    }
    ledger.confirm(requestId, 'admitted')
    options.changed(target)
    return { discussion: { ...source, excerpt, sessionId: target, title: current.topic || current.name || source.jobName } }
  }

  const plugin: GatewayPlugin = app => {
    const path = '/api/automation-replies'
    const protect: MiddlewareHandler = async (c, next) => {
      c.header('Cache-Control', 'no-store')
      if (projectId !== sessions.projectId || !await options.authorize(c.req.raw)) return c.json({ error: 'forbidden' }, 403)
      await next()
    }
    const handle = (action: (c: Context) => Promise<object>) => async (c: Context) => {
      try { return c.json(await action(c)) }
      catch (error) {
        if (error instanceof ReplyError) return c.json({ error: error.code }, error.status)
        return c.json({ error: 'discussion_unavailable' }, 503)
      }
    }
    app.get(path, protect, handle(async c => {
      const ids = c.req.queries('sessionId')
      const id = ids?.[0]
      if (!id || ids?.length !== 1 || !(runKey.safeParse(id).success || /^web:chat-[\w-]{1,128}$/.test(id))) {
        throw new ReplyError(400, 'invalid_session')
      }
      return lookup(id)
    }))
    app.post(path, protect, bodyLimit({ maxSize: 100_000, onError: c => c.json({ error: 'too_large' }, 413) }), handle(async c => {
      const parsed = requestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new ReplyError(400, 'invalid_request')
      return serial(parsed.data.runSessionId, () => send(parsed.data, c.req.raw))
    }))
  }
  return Object.assign(plugin, { close: () => ledger.close() })
}
