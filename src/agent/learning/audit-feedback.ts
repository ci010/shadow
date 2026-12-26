import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isOwnerSession } from '../../sessions/owner-policy.ts'
import { reflectionScope } from '../../sessions/reflection-hook.ts'
import type { SessionState } from '../../sessions/session-store.ts'
import type { SlashCommandContext } from '../../slash-commands/index.ts'

const ratings = ['helpful', 'wrong', 'not_useful', 'applied', 'clear'] as const
export type FeedbackRating = typeof ratings[number]
const change = /^[a-f0-9]{64}$/
const hash = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export const feedbackUnavailable = 'Error: Feedback unavailable.'
export const feedbackUsage = `/learn feedback <changeId> ${ratings.join('|')}`

export function parseFeedback(args: string) {
  const [command, id, label, extra] = args.trim().split(/\s+/, 4)
  const rating = ratings.find(value => value === label)
  if (command === 'feedback' && change.test(id) && rating && !extra) return { id, rating }
}

function owner(state: SessionState, projectId: string) {
  return isOwnerSession(state, projectId) && !state.channelSource && !state.channelBoundary && !state.task
    && !state.parentToolCallId && !state.serviceGeneration && !state.automaticWork && !state.automationReplyTo
    && !state.retirement && !state.createdBySessionId
}

// AgentApp dispatches interactive channel messages only. Bind the parsed action
// to the actual Web adapter envelope as well, not just the dispatcher admin bit.
export function canRate(ctx: SlashCommandContext, id: string, rating: FeedbackRating,
  state: SessionState | null | undefined, projectId: string | undefined): boolean {
  const { msg, sessionId } = ctx
  if (!projectId || !state || state.sessionId !== sessionId || !owner(state, projectId)
    || ctx.admin !== true || msg.admin !== true || msg.channel !== 'web' || msg.senderId !== 'web-user'
    || !msg.chatId || sessionId !== `web:${msg.chatId}` || msg.isGroup || msg.channelAddress || msg.channelAdmissionId
    || msg.retry || msg.silent || msg.delivery || msg.eventMeta || msg.displayMetadata || msg.channelLocation
    || !msg.messageId || msg.platformMessageId !== msg.messageId) return false
  const raw = /^\/learn\s+([\s\S]+)$/i.exec(msg.content.trim())
  const action = raw && parseFeedback(raw[1])
  return !!action && action.id === id && action.rating === rating
}

type Entry = { changeId: string; at: number; rating: FeedbackRating; sessionId: string }
const scope = (state: SessionState) => hash(state.physicalIdVersion, reflectionScope(state))

/** Latest explicit vote per Project change. The stats connection is borrowed. */
export class AuditFeedback {
  constructor(private db: DatabaseSync, private projectId: string) {
    db.exec(`CREATE TABLE IF NOT EXISTS audit_feedback (
      project TEXT NOT NULL, change_id TEXT NOT NULL, at INTEGER NOT NULL, rating TEXT NOT NULL,
      session_hash TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(project, change_id))`)
  }

  record(ctx: SlashCommandContext, id: string, rating: FeedbackRating,
    allow: (sessionId: string) => SessionState | undefined, visible: (changeId: string) => boolean): string {
    const state = allow(ctx.sessionId)
    if (!state || !canRate(ctx, id, rating, state, this.projectId) || !visible(id)) return feedbackUnavailable
    if (rating === 'clear') {
      this.db.prepare('DELETE FROM audit_feedback WHERE project=? AND change_id=?').run(this.projectId, id)
      return 'Feedback cleared.'
    }
    this.db.prepare(`INSERT OR REPLACE INTO audit_feedback(project, change_id, at, rating, session_hash, scope)
      VALUES(?,?,?,?,?,?)`).run(this.projectId, id, Date.now(), rating, hash(this.projectId, ctx.sessionId), scope(state))
    return 'Feedback saved.'
  }

  audit(allowed: Iterable<SessionState>, visible: (changeId: string) => boolean): Entry[] {
    const rows = this.db.prepare('SELECT * FROM audit_feedback WHERE project=? ORDER BY at DESC, change_id').all(this.projectId)
    if (!rows.length) return []
    const states = new Map<string, SessionState>()
    for (const state of allowed) {
      if (owner(state, this.projectId)) states.set(hash(this.projectId, state.sessionId), state)
    }
    const entries: Entry[] = []
    for (const row of rows) {
      const state = states.get(String(row.session_hash))
      const rating = ratings.find(value => value === row.rating)
      const { change_id: changeId, at } = row
      if (!state || scope(state) !== row.scope || !rating || rating === 'clear'
        || typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0
        || typeof changeId !== 'string' || !change.test(changeId) || !visible(changeId)) continue
      entries.push({ changeId, at, rating, sessionId: state.sessionId })
    }
    return entries
  }

  forget(sessionId: string): void {
    this.db.prepare('DELETE FROM audit_feedback WHERE project=? AND session_hash=?').run(this.projectId, hash(this.projectId, sessionId))
  }
}
