import { randomInt, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../utils/sqlite.ts'
import { digest, token } from './store.ts'
import { TeamStore } from './team-store.ts'
import type { MemberDevices, Principal } from './member-devices.ts'

const sessionCookie = '__Host-shadow-session'
const cookie = (value: string) => `${sessionCookie}=${value}; Path=/; Max-Age=${value ? 3600 : 0}; HttpOnly; Secure; SameSite=Strict`
function check(value: unknown): asserts value {
  if (!value) throw new Error('Denied')
}
function text(value: unknown) {
  check(typeof value === 'string' && value.trim() && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value))
  return value
}
function credential(value: unknown) {
  const raw = text(value)
  check(/^[A-Za-z0-9_-]{43}$/.test(raw))
  return digest(raw)
}
function bytes(value: unknown, length: number) {
  const raw = text(value), buffer = Buffer.from(raw, 'base64')
  check(buffer.length === length && buffer.toString('base64') === raw)
  return buffer
}

type Pairing = { id: string; user: string; label: string; key: string; until: number; approvedBy?: string }
export type Projects = () => { id: string; name: string }[]
export class Accounts {
  // Short-lived challenges and pairing requests die with the HTTPS listener.
  private challenges = new Map<string, number>()
  private pending = new Map<string, Pairing>()
  constructor(private db: DatabaseSync, private origin: string, private projects: Projects, private now = Date.now,
    private members?: MemberDevices) {}

  private session(id: string, user: string) {
    const session = token()
    check(this.db.prepare('UPDATE devices SET session=?,deadline=? WHERE id=? AND user=?')
      .run(digest(session), this.now() + 3600_000, id, user).changes)
    return { body: { user }, cookies: [cookie(session)] }
  }

  private bind(user: string, label: string, key: string) {
    const id = randomUUID()
    this.db.prepare('INSERT INTO devices(id,user,label,publicKey) VALUES(?,?,?,?)').run(id, user, label, key)
    return this.session(id, user)
  }

  admission(header: string, touch = false) {
    const raw = header.split(/;\s*/).find(c => c.startsWith(`${sessionCookie}=`))?.slice(sessionCookie.length + 1)
    if (!raw) return
    const hash = digest(raw)
    const read = () => this.db.prepare('SELECT id,user,deadline,publicKey FROM devices WHERE session=? AND deadline>?').get(hash, this.now())
    const row = read()
    if (!row) return
    const renew = touch && Number(row.deadline) < this.now() + 1800_000
    if (renew) this.db.prepare('UPDATE devices SET deadline=? WHERE session=?').run(this.now() + 3600_000, hash)
    return { user: String(row.user), id: String(row.id), key: String(row.publicKey),
      live: () => this.db.isOpen && read()?.id === row.id, renewal: renew ? cookie(raw) : undefined }
  }

  async handle(action: string, input: Record<string, unknown>, header: string): Promise<{ body: object; cookies?: string[] }> {
    const db = this.db
    if (action === 'challenge') {
      const challenge = token()
      if (this.challenges.size >= 1024) this.challenges.delete(this.challenges.keys().next().value!)
      this.challenges.set(challenge, this.now() + 60_000)
      return { body: { challenge } }
    }
    if (['status', 'logout', 'subscribe', 'lookup'].includes(action)) {
      const auth = this.admission(header)
      if (action === 'status' && !auth) return { body: {} }
      check(auth)
      if (action === 'logout') {
        db.prepare('UPDATE devices SET session=NULL,deadline=NULL WHERE id=?').run(auth.id)
        return { body: {}, cookies: [cookie('')] }
      }
      return this.account(action, input, auth)
    }

    // The browser signs the exact operation, origin and payload with its own P-256 key.
    const challenge = text(input.challenge), expires = this.challenges.get(challenge)
    this.challenges.delete(challenge)
    check(expires && expires > this.now())
    const key = text(input.key), data = input.data
    check(data && typeof data === 'object' && !Array.isArray(data))
    const publicKey = await crypto.subtle.importKey('raw', bytes(key, 65), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    const message = JSON.stringify(['shadow-device-v1', this.origin, action, challenge, data])
    check(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, bytes(input.signature, 64), new TextEncoder().encode(message)))
    check(this.db.isOpen && expires > this.now())
    if (['revoke','rotateRecovery','approve','childOffer','profile'].includes(action)) {
      const auth = this.admission(header)
      check(auth && auth.key === key)
      return this.account(action, data as Record<string, unknown>, auth)
    }
    return transaction(db, () => this.apply(action, data as Record<string, unknown>, key, header))
  }

  /** Called only after a verified browser request or a native gateway grant. */
  async desktop(action: string, data: Record<string, unknown>, actor: Principal) {
    check(this.members && this.members.active(actor) && (actor.id === 'main' || actor.id.startsWith('child:')))
    if (action === 'admit') {
      check(actor.id === 'main' && Object.keys(data).length === 1)
      new TeamStore(this.db).admit(text(data.user))
      return {}
    }
    if (action === 'memberOffer') {
      check(actor.id.startsWith('child:') && !Object.keys(data).length)
      return this.members.invite(actor, 'new')
    }
    return (await this.account(action, data, actor)).body
  }

  private async account(action: string, input: Record<string, unknown>, auth: Principal): Promise<{body: object; cookies?: string[]}> {
    const db = this.db
    const team = new TeamStore(db)
    if (action === 'profile') return { body: { profile: team.updateProfile(auth.user, input) } }
    if (action === 'status') {
      const user = auth.user
      const portalOnly = !team.admitted(user), profile = team.profile(user)
      const subscriptions = new Set(db.prepare('SELECT project FROM subscriptions WHERE user=?').all(user).map(r => r.project))
      return { body: { user, hasRecovery: !!db.prepare('SELECT recovery FROM users WHERE user=?').get(user)?.recovery,
        profile, portalOnly, displayNames: portalOnly ? { [user]: profile.displayName } : team.displayNames(),
        ...(this.origin && { webOrigin: this.origin }),
        ...(this.members && !portalOnly && { childAvailable: this.members.canInvite() }),
        devices: [...(this.members?.devices(user) ?? []),
          ...db.prepare('SELECT id,label FROM devices WHERE user=?').all(user).map(r => ({ ...r, id: String(r.id), kind: 'browser' }))]
          .map(r => ({ ...r, current: r.id === auth.id })),
        projects: this.projects().map(p => ({ id: p.id, name: p.name, subscribed: subscriptions.has(p.id) })),
      } }
    }
    if (['subscribe', 'lookup'].includes(action)) {
      if (action === 'lookup') {
        const pending = this.pending.get(text(input.code))
        check(pending && !pending.approvedBy && pending.user === auth.user && pending.until > this.now())
        return { body: { label: pending.label, id: pending.id } }
      }
      const project = text(input.id)
      check(typeof input.subscribed === 'boolean' && this.projects().some(p => p.id === project))
      db.prepare(input.subscribed ? 'INSERT OR IGNORE INTO subscriptions VALUES(?,?)' :
        'DELETE FROM subscriptions WHERE user=? AND project=?').run(auth.user, project)
      return { body: {} }
    }

    const { id, user } = auth
    if (action === 'childOffer') {
      check(this.members && !Object.keys(input).length)
      return { body: await this.members.invite(auth) }
    }
    if (action === 'revoke') {
      const target = text(input.id)
      const table = target.startsWith('child:') ? 'child_members' : 'devices'
      check(db.prepare(`DELETE FROM ${table} WHERE user=? AND id=?`).run(user, target).changes)
      return { body: { current: target === id }, cookies: target === id ? [cookie('')] : undefined }
    }
    if (action === 'rotateRecovery') {
      const recovery = token()
      db.prepare('UPDATE users SET recovery=? WHERE user=?').run(digest(recovery), user)
      return { body: { recovery } }
    }
    check(action === 'approve')
    const request = [...this.pending.values()].find(p => p.id === input.id)
    check(request && request.user === user && request.until > this.now() && !request.approvedBy)
    request.approvedBy = id
    return { body: {} }
  }

  private apply(action: string, data: Record<string, unknown>, key: string, header: string) {
    const db = this.db, now = this.now()
    const device = db.prepare('SELECT id,user FROM devices WHERE publicKey=?').get(key)
    const active = this.admission(header)
    if (action === 'binding') return { body: { bound: !!device } }
    if (device) {
      const id = String(device.id), user = String(device.user)
      if (action === 'resume') {
        check(!active || active.id === id)
        return this.session(id, user)
      }
      throw new Error('Denied')
    }
    check(!active)
    if (action === 'enroll') {
      const hash = credential(data.ticket)
      const portalOnly = db.prepare('SELECT 1 FROM portal_tickets WHERE hash=?').get(hash)
      const ticket = db.prepare('DELETE FROM invitations WHERE hash=? AND expires>? RETURNING user,reset').get(hash, now)
      check(ticket)
      const user = String(ticket.user)
      if (!ticket.reset) {
        db.prepare('INSERT INTO users(user) VALUES(?)').run(user)
        if (portalOnly) db.prepare('INSERT INTO portal_only VALUES(?)').run(user)
      }
      return this.bind(user, text(data.label), key)
    }
    if (action === 'recover') {
      const user = text(data.user)
      check(db.prepare('UPDATE users SET recovery=NULL WHERE user=? AND recovery=?').run(user, credential(data.recovery)).changes)
      db.prepare('DELETE FROM devices WHERE user=?').run(user)
      db.prepare('DELETE FROM child_members WHERE user=?').run(user)
      return this.bind(user, text(data.label), key)
    }
    if (action === 'request') {
      for (const [code, p] of this.pending) if (p.until <= now || p.key === key) this.pending.delete(code)
      check(this.pending.size < 1024)
      let code: string
      do { code = String(randomInt(100_000_000)).padStart(8, '0') } while (this.pending.has(code))
      this.pending.set(code, { id: randomUUID(), key, user: text(data.user), label: text(data.label), until: now + 180_000 })
      return { body: { code } }
    }
    check(action === 'finish')
    const code = text(data.code), pending = this.pending.get(code)
    check(pending && pending.key === key && pending.until > now && pending.approvedBy)
    check(this.members && (pending.approvedBy === 'main' || pending.approvedBy.startsWith('child:'))
        ? this.members.active({ id: pending.approvedBy, user: pending.user })
        : db.prepare('SELECT 1 FROM devices WHERE id=? AND user=?').get(pending.approvedBy, pending.user))
    this.pending.delete(code)
    return this.bind(pending.user, pending.label, key)
  }
}
