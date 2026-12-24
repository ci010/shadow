import type { DatabaseSync } from 'node:sqlite'
import type { StartupOwnershipStates } from '../projects/session-ownership.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { transaction } from '../utils/sqlite.ts'

type Personal = { readAt?: number; following?: boolean }

function session(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 512 || value.trim() !== value ||
    /[\x00-\x1f\x7f]/.test(value) || !value.isWellFormed()) throw new Error('Invalid session ID')
  return value
}

// null starts an independent Web conversation; undefined is not trusted lineage.
function legacyParent(project: string, id: string, state: SessionState): string | null | undefined {
  if (state.sessionId !== id || state.projectId !== project || state.automation || state.automaticWork ||
    state.statePersistence || state.channelSource || state.channelBoundary || state.serviceGeneration) return
  if (id.startsWith('web:') && (state.mode ?? 'session') === 'session' && state.parentSessionId == null) return null
  if ((state.mode !== 'task' && state.mode !== 'call') || !/^(virtual|task|call):./.test(id)) return
  const parent = state.parentSessionId
  // Executions can also carry a physical history reference, but never inherit via it.
  if (typeof parent !== 'string' || !parent || (state.parent &&
    (state.parent.index !== undefined || state.parent.id !== parent))) return
  return parent
}

// Keep member-created sessions and their execution children distinct from local/legacy Web sessions.
export class TeamStore {
  readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  initial(): string | undefined {
    const row = this.db.prepare('SELECT initial_user FROM team_settings WHERE id=1').get()
    return row && String(row.initial_user)
  }

  profile(user: string): { displayName: string; completed: boolean } {
    const row = this.db.prepare(`SELECT coalesce(display_name,user) AS name,
      display_name IS NOT NULL OR default_owner.id IS NULL AS completed
      FROM users LEFT JOIN profiles USING(user) LEFT JOIN default_owner USING(user) WHERE user=?`).get(user)
    if (!row) throw new Error('Unknown account')
    return { displayName: String(row.name), completed: Boolean(row.completed) }
  }

  displayNames(): Record<string, string> {
    return Object.fromEntries(this.db.prepare(`SELECT user,coalesce(display_name,user) AS name FROM users
      LEFT JOIN profiles USING(user) WHERE user NOT IN (SELECT user FROM portal_only)`)
      .all().map(row => [String(row.user), String(row.name)]))
  }

  updateProfile(user: string, input: Record<string, unknown>) {
    const name = input.displayName
    if (Object.keys(input).length !== 1 || !Object.hasOwn(input, 'displayName') || typeof name !== 'string' ||
      !name || name.trim() !== name || !name.isWellFormed() || [...name].length > 32 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name)) throw new Error('Invalid display name')
    const normalized = name.normalize('NFKC').toLowerCase()
    return transaction(this.db, () => {
      if (normalized !== user && this.db.prepare(`SELECT 1 FROM users WHERE user=?
        UNION ALL SELECT 1 FROM invitations WHERE user=? AND expires>?
        UNION ALL SELECT 1 FROM child_approvals WHERE user=?`).get(normalized, normalized, Date.now(), normalized)) {
        throw new Error('Name reserved')
      }
      this.db.prepare(`INSERT INTO profiles(user,display_name,normalized) VALUES(?,?,?)
        ON CONFLICT(user) DO UPDATE SET display_name=excluded.display_name, normalized=excluded.normalized`)
        .run(user, name, normalized)
      return this.profile(user)
    })
  }

  admitted(user: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM users WHERE user=? AND user NOT IN (SELECT user FROM portal_only)
      AND EXISTS(SELECT 1 FROM team_settings)`).get(user)
  }

  portalUsers(): string[] {
    return this.db.prepare('SELECT user FROM portal_only ORDER BY user').all().map(row => String(row.user))
  }

  admit(user: string): void {
    if (!this.db.prepare('DELETE FROM portal_only WHERE user=?').run(user).changes) throw new Error('Not a portal account')
  }

  enable(user: string): void {
    // v1 enrollment appends to users, with no timestamp column. Never replace the singleton.
    const result = this.db.prepare(`INSERT INTO team_settings(id,initial_user)
      SELECT 1,user FROM users WHERE user=? AND user=(SELECT user FROM users ORDER BY rowid LIMIT 1)
      ON CONFLICT(id) DO NOTHING`).run(user)
    if (!result.changes) throw new Error('工作台已开通，或指定账号不是首位已登记用户')
  }

  private requireEnabled(): string {
    const initial = this.initial()
    if (!initial) throw new Error('Team workbench disabled')
    return initial
  }

  owner(projectId: string, sessionId: string): string | undefined {
    const row = this.db.prepare('SELECT user FROM team_owners WHERE project=? AND session=?').get(projectId, session(sessionId))
    return row && String(row.user)
  }

  isMember(projectId: string, sessionId: string): boolean {
    return this.db.prepare('SELECT origin FROM team_owners WHERE project=? AND session=?')
      .get(projectId, session(sessionId))?.origin === 'member'
  }

  private insertOwner() {
    return this.db.prepare(`INSERT INTO team_owners(project,session,user,origin) VALUES(?,?,?,?)
      ON CONFLICT(project,session) DO NOTHING`)
  }

  claim(projectId: string, sessionId: string, user: string): void {
    this.requireEnabled()
    transaction(this.db, () => {
      const result = this.insertOwner().run(projectId, session(sessionId), user, 'member')
      if (!result.changes && this.owner(projectId, sessionId) !== user) throw new Error('Session already claimed')
    })
  }

  recordLegacy(projectId: string, sessionIds: string[]): void {
    const initial = this.requireEnabled()
    const insert = this.insertOwner()
    transaction(this.db, () => {
      for (const id of sessionIds) insert.run(projectId, session(id), initial, 'legacy')
    })
  }

  recordLegacySessions(project: string, snapshot: StartupOwnershipStates): void {
    const initial = this.requireEnabled()
    const insert = this.insertOwner()
    const lookup = this.db.prepare('SELECT user,origin FROM team_owners WHERE project=? AND session=?')
    transaction(this.db, () => {
      // Never stitch a partial chain across backends or choose between conflicting snapshots.
      for (const [states, other] of [[snapshot.jsonl, snapshot.sqlite], [snapshot.sqlite, snapshot.jsonl]]) {
        if (!states) continue
        const children = new Map<string, string[]>()
        const queue: string[] = []
        for (const [id, state] of Object.entries(states)) {
          const parent = legacyParent(project, id, state)
          if (parent === undefined || (other && Object.hasOwn(other, id) && legacyParent(project, id, other[id]) !== parent)) continue
          if (parent === null) {
            insert.run(project, session(id), initial, 'legacy')
            queue.push(id)
          } else {
            if (!children.has(parent)) children.set(parent, [])
            children.get(parent)!.push(id)
          }
        }
        // Only rooted trees are reachable. Existing claims win, including member roots;
        // conflicting intermediate claims break the chain instead of transferring ownership.
        for (const parent of queue) {
          const ids = children.get(parent)
          if (!ids) continue
          const owner = lookup.get(project, parent)!
          for (const id of ids) {
            const result = insert.run(project, session(id), owner.user, owner.origin)
            if (result.changes || lookup.get(project, id)?.user === owner.user) queue.push(id)
          }
        }
      }
    })
  }

  migrateLegacyReads(projectId: string, reads: () => ReadonlyMap<string, string>): void {
    transaction(this.db, () => {
      // Even an empty snapshot is final: later writes belong to the legacy mobile path.
      const owner = this.db.prepare(`SELECT user FROM default_owner WHERE user=(SELECT initial_user FROM team_settings)`).get()
      if (!owner || !this.db.prepare('INSERT INTO legacy_reads(project) VALUES(?) ON CONFLICT DO NOTHING').run(projectId).changes) return
      const advance = this.db.prepare(`INSERT INTO team_personal(project,user,session,read_at) VALUES(?,?,?,?)
        ON CONFLICT(project,user,session) DO UPDATE SET read_at=excluded.read_at
        WHERE read_at IS NULL OR excluded.read_at>read_at`)
      for (const [id, at] of reads()) {
        try { session(id) } catch { continue }
        // SessionReadThrough stores only fixed-width UTC final reply timestamps.
        if (typeof at !== 'string' || at.length !== 24) continue
        const ms = Date.parse(at)
        if (!Number.isFinite(ms) || ms < 0 || new Date(ms).toISOString() !== at) continue
        advance.run(projectId, owner.user, id, ms)
      }
    })
  }

  state(projectId: string, user: string): {
    user: string; initialUser: string; owners: Record<string, string>; personal: Record<string, Personal>
  } {
    const initialUser = this.requireEnabled()
    const owners = Object.fromEntries(this.db.prepare('SELECT session,user FROM team_owners WHERE project=?')
      .all(projectId).map(row => [String(row.session), String(row.user)]))
    const personal = Object.fromEntries(this.db.prepare(`SELECT session,read_at,following FROM team_personal
      WHERE project=? AND user=?`).all(projectId, user).map(row => {
      const value: Personal = {}
      if (row.read_at !== null) value.readAt = Number(row.read_at)
      if (row.following !== null) value.following = Boolean(row.following)
      return [String(row.session), value] as const
    }))
    return { user, initialUser, owners, personal }
  }

  // The caller resolves project/session existence; personal state never implies ownership.
  update(projectId: string, user: string, input: unknown): void {
    this.requireEnabled()
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'sessionId') ||
      Object.keys(input).some(k => !['sessionId', 'readAt', 'following'].includes(k))) throw new Error('Invalid personal state')
    const { sessionId, readAt, following } = input as Record<string, unknown>
    const hasRead = Object.hasOwn(input, 'readAt'), hasFollow = Object.hasOwn(input, 'following')
    if ((!hasRead && !hasFollow) ||
      (hasRead && (typeof readAt !== 'number' || !Number.isSafeInteger(readAt) || readAt < 0 || readAt > 8.64e15)) ||
      (hasFollow && typeof following !== 'boolean')) throw new Error('Invalid personal state')
    this.db.prepare(`INSERT INTO team_personal(project,user,session,read_at,following) VALUES(?,?,?,?,?)
      ON CONFLICT(project,user,session) DO UPDATE SET
        read_at=CASE WHEN read_at IS NULL OR excluded.read_at>read_at THEN excluded.read_at ELSE read_at END,
        following=coalesce(excluded.following,following)`)
      .run(projectId, user, session(sessionId), hasRead ? Number(readAt) : null, hasFollow ? Number(following) : null)
  }
}
