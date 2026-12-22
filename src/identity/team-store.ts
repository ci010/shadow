import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../utils/sqlite.ts'

type Personal = { readAt?: number; following?: boolean }

function session(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 512 || value.trim() !== value ||
    /[\x00-\x1f\x7f]/.test(value) || !value.isWellFormed()) throw new Error('Invalid session ID')
  return value
}

// Keep member-created sessions and their execution children distinct from local/legacy Web sessions.
export class TeamStore {
  readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  initial(): string | undefined {
    const row = this.db.prepare('SELECT initial_user FROM team_settings WHERE id=1').get()
    return row && String(row.initial_user)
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
