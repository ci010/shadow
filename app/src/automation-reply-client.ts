import { reactive } from 'vue'
import { CHAT_TOKEN_PATTERN } from '../../src/shared/chat-id.ts'
import { apiUrl, projectBase } from './api-url.ts'
import type { AutomationReplies, ReplyState, ResultDiscussion, ResultPublication } from './automation-reply.ts'
import { createUuid } from './uuid.ts'

interface Entry extends ReplyState {
  revision: number
  intent?: { message: string; requestId: string; recreate?: true }
}

function parsePublication(value: unknown, run: string, link?: ResultDiscussion): ResultPublication | undefined {
  if (value === undefined) return
  const receipt = value as Partial<ResultPublication> | null
  if (!receipt || typeof receipt.runId !== 'string' || `cron:${receipt.runId}` !== run
    || typeof receipt.jobId !== 'string' || !receipt.jobId.trim() || (link && link.jobId !== receipt.jobId)
    || typeof receipt.startedAt !== 'string' || !Number.isFinite(Date.parse(receipt.startedAt))
    || typeof receipt.publishedAt !== 'string' || !Number.isFinite(Date.parse(receipt.publishedAt))
    || (receipt.status !== 'completed' && receipt.status !== 'failed') || typeof receipt.timedOut !== 'boolean') {
    throw Error('Invalid publication')
  }
  return receipt as ResultPublication
}

function parseLink(value: unknown, project: string, run: string, session: string): ResultDiscussion {
  const link = value as Partial<ResultDiscussion> | null
  if (!link || link.projectId !== project || link.runSessionId !== run || !run.startsWith('cron:')
    || typeof link.sessionId !== 'string' || !link.sessionId.startsWith('web:chat-')
    || (!CHAT_TOKEN_PATTERN.test(link.sessionId.slice('web:chat-'.length))
      && !/^web:chat-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(link.sessionId))
    || (session !== run && session !== link.sessionId)
    || typeof link.jobId !== 'string' || !link.jobId.trim() || typeof link.jobName !== 'string'
    || typeof link.publishedAt !== 'string' || !Number.isFinite(Date.parse(link.publishedAt))
    || typeof link.title !== 'string' || typeof link.excerpt !== 'string'
    || (link.sourceMissing !== undefined && link.sourceMissing !== true)) throw Error('Invalid discussion')
  return link as ResultDiscussion
}

/** Workspace lifetime: switching tabs must not lose an unacknowledged send or
 * reuse its request ID for a different Project, host, run or message. */
export function createAutomationReplies(host: () => string): AutomationReplies {
  const entries = new Map<string, Entry>()
  function state(project: string, run: string) {
    const key = JSON.stringify([host(), project, run])
    let entry = entries.get(key)
    if (!entry) {
      entry = reactive<Entry>({ lookup: 'initial', sending: false, draft: '', revision: 0 })
      entries.set(key, entry)
    }
    return entry
  }
  const endpoint = (project: string, sessionId?: string) => apiUrl(projectBase(host(), project),
    '/api/automation-replies', sessionId ? { sessionId } : undefined)
  return {
    state,
    async load(project, run, session) {
      const entry = state(project, run)
      if (entry.sending) return
      const revision = ++entry.revision
      entry.lookup = 'loading'
      try {
        const response = await fetch(endpoint(project, session), { signal: AbortSignal.timeout(15000), cache: 'no-store' })
        if (!response.ok) throw Error('Lookup failed')
        const data = await response.json()
        const link = data.discussion === null ? undefined : parseLink(data.discussion, project, run, session)
        const publication = session === run ? parsePublication(data.publication, run, link) : undefined
        if (revision !== entry.revision) return
        if (session === run) entry.publication = publication
        entry.lookup = 'ready'
        entry.link = link
        entry.deliveryUnknown = !!link && data.deliveryUnknown === true
        if (entry.deliveryUnknown) entry.failure = 'unknown'
        else if (link && entry.failure === 'unknown') entry.failure = undefined
        entry.closed = link ? undefined : data.deleted === true ? 'deleted' : data.archived === true ? 'archived' : undefined
        if (entry.closed && entry.failure === 'unknown') {
          // Only an explicit new conversation may supersede an uncertain send.
          entry.failure = undefined
          entry.intent = undefined
        }
        return link
      } catch {
        if (revision === entry.revision) {
          entry.lookup = 'failed'
          entry.link = undefined
          if (session === run) entry.publication = undefined
        }
      }
    },
    async send(project, run, message, recreate = false) {
      const entry = state(project, run)
      if (entry.sending || entry.failure === 'unknown' || !!entry.closed !== recreate || !message.trim() || message.length > 16000) throw Error('Not ready')
      ++entry.revision
      entry.sending = true
      entry.failure = undefined
      try {
        if (entry.intent?.message !== message || !!entry.intent.recreate !== recreate) {
          entry.intent = { message, requestId: createUuid(), ...(recreate && { recreate: true }) }
        }
        const response = await fetch(endpoint(project), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000),
          body: JSON.stringify({ runSessionId: run, ...entry.intent }),
        })
        const data = await response.json()
        if (!response.ok) {
          if (response.status === 409 && data.error === 'workspace_unavailable') entry.failure = 'workspace'
          if (response.status === 409 && (data.error === 'discussion_deleted' || data.error === 'discussion_archived')) {
            entry.closed = data.error === 'discussion_deleted' ? 'deleted' : 'archived'
            entry.intent = undefined
          }
          if (response.status === 409 && data.error === 'delivery_unknown') entry.failure = 'unknown'
          throw Error('Reply failed')
        }
        const link = parseLink(data.discussion, project, run, run)
        entry.link = link
        entry.deliveryUnknown = false
        entry.intent = undefined
        entry.draft = ''
        entry.closed = undefined
        return link
      } catch (error) {
        entry.failure ??= 'send'
        throw error
      } finally {
        entry.lookup = 'ready'
        entry.sending = false
      }
    },
  }
}
