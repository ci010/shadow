import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { safePath } from '../../knowledge/safe-path.ts'
import { isOwnerSession } from '../../sessions/owner-policy.ts'
import { reflectionScope } from '../../sessions/reflection-hook.ts'
import { hasTruncatedLegacyHistory, physicalSessionId } from '../../sessions/session-identity.ts'
import type { SessionState } from '../../sessions/session-store.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { projectStoragePath } from '../../utils/data-paths.ts'
import { auditDiff } from './audit-diff.ts'

export interface ActiveChange {
  path: string
  revision: string
  previousRevision: string
  bodyRevision?: string
  eventId?: string
  diff?: string
}
export type ActiveHook = (change: ActiveChange, context: ExecutionContext) => void
export interface ActiveEntry extends ActiveChange {
  id: string; at: number; sessionId: string; physicalId: string; segmentIndex: number
}
export const activeRevision = (text: string) => createHash('sha256').update(text).digest('hex')
const hash = /^[0-9a-f]{64}$/
const event = /^memory\/events\/\d{4}-\d\d-\d\d\.jsonl$/
const skill = /^skills\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/SKILL\.md$/u
const sensitive = /(?:password|passwd|secret|credentials?|private[-_ ]?key|api[-_ ]?key|access[-_ ]?token|authorization|bearer\s|cookie\s*[:=]|token\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[\w-]{8}|[\w+/=-]{40,}|```|~~~|<script|密码|密钥|令牌)/i

// Only allow previews for known prose collections. Never derive a preview from
// an event, an identity, a package resource, YAML frontmatter or a raw payload.
function previewable(path: string) {
  return skill.test(path) || /^memory\/(topics|decisions|tools|concepts)\/[^/]+\.md$/.test(path)
}
function clean(change: ActiveChange): ActiveChange | undefined {
  const { path, revision, previousRevision, bodyRevision, eventId, diff } = change
  if (typeof revision !== 'string' || typeof previousRevision !== 'string' || typeof path !== 'string'
    || path.length > 512 || /\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[\w-]{8}/.test(path)) return
  if (path.split('/').some(part => !part || part.startsWith('.') || /[<>:"\\|?*\x00-\x1f\x7f]|[. ]$|~\d/.test(part))) return
  if (event.test(path)) {
    if (eventId === revision && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(revision)) {
      return { path, revision, previousRevision: 'missing', eventId }
    }
    return
  }
  if (!skill.test(path) && !/^memory\/(?!sessions\/|events\/).+\.md$/i.test(path)) return
  if (!hash.test(revision) || !(hash.test(previousRevision) || previousRevision === 'missing' || previousRevision === 'unknown')) return
  const value: ActiveChange = { path, revision, previousRevision }
  if (skill.test(path) && typeof bodyRevision === 'string' && hash.test(bodyRevision)) value.bodyRevision = bodyRevision
  if (previewable(path) && typeof diff === 'string' && diff && diff.length <= 4096 && !sensitive.test(diff)) value.diff = diff
  return value
}

/** The mutation is already committed. Observation must never cause a retry. */
export function notifyActive(hook: ActiveHook | undefined, context: ExecutionContext, build: () => ActiveChange,
  prose?: () => [string, string] | undefined): void {
  if (!hook) return
  try {
    const change = clean(build())
    if (!change) return
    if (prose && previewable(change.path)) {
      try {
        const texts = prose()
        if (texts && texts[0] !== texts[1] && !texts.some(t => t.length > 256_000 || sensitive.test(t))) {
          const diff = auditDiff(...texts)
          if (diff && diff.length <= 4096 && !sensitive.test(diff)) change.diff = diff
        }
      } catch { /* retain revision-only evidence */ }
    }
    void Promise.resolve(hook(change, context)).catch(() => {})
  } catch { /* never expose the payload in diagnostics */ }
}

/** Project-private, independent of the selected session persistence backend. */
export class ActiveAudit {
  private db: DatabaseSync
  private closed = false
  storageFailures = 0

  constructor(workspace: string, private projectId: string) {
    const root = projectStoragePath(workspace, '.learning')
    safePath(workspace)
    const state = projectStoragePath(workspace, 'state')
    mkdirSync(state, { recursive: true, mode: 0o700 })
    safePath(state)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    safePath(root)
    const file = projectStoragePath(workspace, '.learning', 'active-v1.sqlite')
    try { closeSync(openSync(file, 'wx', 0o600)) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
    const stat = safePath(file)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe active audit store')
    this.db = new DatabaseSync(file)
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), project TEXT NOT NULL)')
      this.db.prepare('INSERT OR IGNORE INTO owner VALUES(1,?)').run(projectId)
      if (this.db.prepare('SELECT project FROM owner').get()?.project !== projectId) throw new Error('Foreign active audit store')
      this.db.exec(`PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS changes (id TEXT PRIMARY KEY, at INTEGER NOT NULL, session TEXT NOT NULL,
          physical TEXT NOT NULL, segment INTEGER NOT NULL, scope TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS retention (id INTEGER PRIMARY KEY CHECK(id=1), evicted INTEGER NOT NULL);
        INSERT OR IGNORE INTO retention VALUES (1,0);
        CREATE TRIGGER IF NOT EXISTS cap AFTER INSERT ON changes BEGIN
          DELETE FROM changes WHERE rowid <= (SELECT rowid FROM changes ORDER BY rowid DESC LIMIT 1 OFFSET 1024);
          UPDATE retention SET evicted=evicted+changes() WHERE id=1;
        END;`)
    } catch (error) { this.db.close(); throw error }
  }

  private scope(state: SessionState | undefined, id: string, physical: string, segment: number) {
    if (!state || state.sessionId !== id || id.length > 512 || !isOwnerSession(state, this.projectId)
      || state.channelSource || state.channelBoundary || state.task || state.parentToolCallId || state.serviceGeneration
      || state.automaticWork || state.automationReplyTo || state.retirement || state.createdBySessionId
      || hasTruncatedLegacyHistory(state) || !Number.isSafeInteger(segment) || segment < 0 || segment > state.segmentIndex
      || physicalSessionId(state, segment) !== physical) return
    return activeRevision(reflectionScope(state))
  }

  record(change: ActiveChange, ctx: ExecutionContext, state: SessionState): void {
    // The composition root authorizes the human turn. Never infer a source
    // session from the model-provided log origin or from document content.
    if (this.closed || ctx.projectId !== this.projectId || ctx.channel !== 'web' || ctx.inputSource !== 'user'
      || ctx.isGroup || ctx.channelAddress || ctx.memoryAccess) return
    try {
      const value = clean(change)
      const scope = this.scope(state, ctx.sessionId, ctx.physicalSessionId, state.segmentIndex)
      if (!scope || !value) return
      this.db.prepare('INSERT INTO changes VALUES(?,?,?,?,?,?,?)').run(randomUUID(), Date.now(), ctx.sessionId,
        ctx.physicalSessionId, state.segmentIndex, scope, JSON.stringify(value))
    } catch { this.storageFailures++ }
  }

  audit(allow: (sessionId: string) => SessionState | undefined): ActiveEntry[] {
    const entries: ActiveEntry[] = []
    if (this.closed) return entries
    try {
      const states = new Map<string, SessionState | undefined>()
      for (const row of this.db.prepare('SELECT * FROM changes ORDER BY rowid DESC LIMIT 1024').all()) {
        const sessionId = String(row.session), physicalId = String(row.physical), segmentIndex = Number(row.segment)
        if (!states.has(sessionId)) states.set(sessionId, allow(sessionId))
        if (this.scope(states.get(sessionId), sessionId, physicalId, segmentIndex) !== row.scope) continue
        const value = clean(JSON.parse(String(row.payload)))
        if (value) entries.push({ ...value, id: String(row.id), at: Number(row.at), sessionId, physicalId, segmentIndex })
      }
    } catch { this.storageFailures++ }
    return entries
  }

  get evicted(): number | null {
    try { return Number(this.db.prepare('SELECT evicted FROM retention WHERE id=1').get()!.evicted) }
    catch { return null }
  }

  forget(sessionId: string): void {
    if (this.closed) return
    try { this.db.prepare('DELETE FROM changes WHERE session=?').run(sessionId) }
    catch (error) { this.storageFailures++; throw error }
  }

  close(): void {
    if (!this.closed) this.db.close()
    this.closed = true
  }
}
