import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Secret, TOTP } from 'otpauth'
import { transaction } from '../utils/sqlite.ts'
import { digest, token } from './store.ts'
import { Passkeys, type Key } from './passkey.ts'

const day = 86400
const deviceCookie = '__Host-shadow-device'
const sessionCookie = '__Host-shadow-session'
const cookie = (name: string, value: string, seconds: number) =>
  `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`
const clear = [cookie(deviceCookie, '', 0), cookie(sessionCookie, '', 0)]
function check(value: unknown): asserts value {
  if (!value) throw new Error('Denied')
}
function text(value: unknown) {
  check(typeof value === 'string' && value.length && value.length <= 128 && !/[\x00-\x1f]/.test(value))
  return value
}
function credential(value: unknown) {
  const raw = text(value)
  check(/^[A-Za-z0-9_-]{43}$/.test(raw))
  return digest(raw)
}

export type Projects = () => { id: string; name: string }[]
export class Accounts {
  private readonly passkeys: Passkeys
  private readonly pending = new Map<string, { secret: string; until: number; attempts: number }>()

  constructor(private db: DatabaseSync, private key: Buffer, origin: string, private projects: Projects,
    private now = Date.now) {
    check(key.length === 32)
    this.passkeys = new Passkeys(origin)
  }

  private seal(user: string, secret: string) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(user))
    return Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]).toString('base64')
  }

  private verify(user: string, code: unknown, recoveryHash?: string) {
    const row = this.db.prepare('SELECT * FROM users WHERE user=?').get(user)
    const now = this.now()
    check(row && (!recoveryHash || row.recovery === recoveryHash))
    const expired = Number(row.untilMs) <= now
    check(expired || Number(row.failures) < 5)
    const blob = Buffer.from(String(row.seed), 'base64')
    const cipher = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12))
    cipher.setAAD(Buffer.from(user))
    cipher.setAuthTag(blob.subarray(-16))
    const secret = Buffer.concat([cipher.update(blob.subarray(12, -16)), cipher.final()]).toString()
    const step = this.step(secret, code)
    if (step <= Number(row.lastStep)) {
      this.db.prepare('UPDATE users SET failures=?,untilMs=? WHERE user=?')
        .run(expired ? 1 : Number(row.failures) + 1, expired ? now + 300_000 : Number(row.untilMs), user)
      throw new Error('Denied')
    }
    check(this.db.prepare('UPDATE users SET failures=0,lastStep=? WHERE user=? AND lastStep<?').run(step, user, step).changes)
  }

  private step(secret: string, code: unknown) {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return -1
    const timestamp = this.now()
    const delta = new TOTP({ secret }).validate({ token: code, timestamp, window: 1 })
    return delta === null ? -1 : Math.floor(timestamp / 30_000) + delta
  }

  private session(id: string) {
    const session = token()
    check(this.db.prepare('UPDATE devices SET session=?,deadline=? WHERE id=? AND expires>?')
      .run(digest(session), this.now() + 3600_000, id, this.now()).changes)
    return cookie(sessionCookie, session, 3600)
  }

  private issue(user: string, label: string) {
    const device = token(), id = randomUUID()
    this.db.prepare('DELETE FROM devices WHERE expires<=?').run(this.now())
    this.db.prepare('INSERT INTO devices(id,user,label,hash,expires) VALUES(?,?,?,?,?)')
      .run(id, user, label, digest(device), this.now() + 90 * day * 1000)
    return [cookie(deviceCookie, device, 90 * day), this.session(id)]
  }

  private enroll(action: string, input: Record<string, unknown>) {
    const db = this.db
    const hash = credential(input.ticket)
    const claimed = digest(`claimed:${hash}`)
    const row = db.prepare('SELECT user,expires FROM invitations WHERE hash=? AND expires>?')
      .get(action === 'setup' ? hash : claimed, this.now())
    check(row)
    const name = String(row.user)
    if (action === 'setup') {
      for (const [key, p] of this.pending) if (p.until <= this.now()) this.pending.delete(key)
      const secret = new Secret({ size: 20 }).base32
      check(db.prepare('UPDATE invitations SET hash=? WHERE hash=?').run(claimed, hash).changes)
      this.pending.set(hash, { secret, until: Number(row.expires), attempts: 0 })
      return { body: { user: name, secret } }
    }
    const pending = this.pending.get(hash)
    check(pending && pending.attempts++ < 5)
    const step = this.step(pending.secret, input.code)
    check(step >= 0)
    const recovery = token()
    const result = transaction(db, () => {
      check(db.prepare('DELETE FROM invitations WHERE hash=?').run(claimed).changes)
      db.prepare('INSERT INTO users(user,seed,recovery,lastStep) VALUES(?,?,?,?)')
        .run(name, this.seal(name, pending.secret), digest(recovery), step)
      return this.issue(name, text(input.label))
    })
    this.pending.delete(hash)
    return { body: { recovery }, cookies: result }
  }

  /** Streams recheck both credentials without extending the idle timeout. */
  admission(header: string, touch = false) {
    const cookies = new Map(header.split(/;\s*/).map(part => {
      const [name, value] = part.split('=')
      return [name, value] as const
    }))
    const raw = cookies.get(sessionCookie), device = cookies.get(deviceCookie)
    if (!raw || !device) return
    const pair = [digest(device), digest(raw)]
    const read = () => this.db.prepare(`SELECT user,deadline FROM devices WHERE hash=? AND session=?
      AND expires>? AND deadline>?`).get(...pair, this.now(), this.now())
    const row = read()
    if (!row) return
    const user = String(row.user)
    const renew = touch && Number(row.deadline) < this.now() + 1800_000
    if (renew) this.db.prepare('UPDATE devices SET deadline=? WHERE hash=? AND session=?').run(this.now() + 3600_000, ...pair)
    return { user, live: () => this.db.isOpen && read()?.user === user,
      renewal: renew ? cookie(sessionCookie, raw, 3600) : undefined }
  }

  async handle(action: string, input: Record<string, unknown>, header: string): Promise<{ body: object; cookies?: string[] }> {
    const cookies = new Map(header.split(/;\s*/).map(part => {
      const [name, value] = part.split('=')
      return [name, value] as const
    }))
    const db = this.db
    const deviceHash = digest(cookies.get(deviceCookie) ?? '')
    const sessionHash = digest(cookies.get(sessionCookie) ?? '')
    const current = () => db.prepare(`SELECT d.id,d.user,d.session,d.deadline,u.keys FROM devices d
      JOIN users u ON u.user=d.user WHERE d.hash=? AND d.expires>?`).get(deviceHash, this.now())
    const device = current()
    const active = () => {
      const row = current()
      return row && row.session === sessionHash && Number(row.deadline) > this.now()
    }
    const user = String(device?.user), id = String(device?.id)
    const keys: Key[] = JSON.parse(String(device?.keys ?? '[]'))
    if (action === 'status') {
      const base = { passkeys: this.passkeys.enabled, bound: device?.user, keyCount: keys.length }
      if (!active()) return { body: base }
      const subscriptions = new Set(db.prepare('SELECT project FROM subscriptions WHERE user=?').all(user).map(r => r.project))
      return { body: { ...base, user,
        devices: db.prepare('SELECT id,label FROM devices WHERE user=? AND expires>?').all(user, this.now())
          .map(row => ({ ...row, current: row.id === id })),
        projects: this.projects().map(p => ({ id: p.id, name: p.name, subscribed: subscriptions.has(p.id) })),
      } }
    }
    if (action === 'setup' || action === 'enroll') {
      check(!device)
      return this.enroll(action, input)
    }
    if (action === 'bind') {
      check(!device)
      const name = text(input.user), label = text(input.label)
      this.verify(name, input.code, credential(input.recovery))
      return { body: {}, cookies: transaction(db, () => this.issue(name, label)) }
    }
    check(device)
    if (action === 'resume') {
      if (keys.length) this.verify(user, input.code)
      return { body: {}, cookies: [this.session(id)] }
    }
    const loginScope = `${user}:${id}`
    if (action === 'loginOptions') return { body: await this.passkeys.loginOptions(loginScope, keys) }
    if (action === 'login') {
      const updated = await this.passkeys.login(loginScope, input.response, keys)
      check(current()?.keys === device.keys)
      return transaction(db, () => {
        db.prepare('UPDATE users SET keys=? WHERE user=?').run(JSON.stringify(keys.map(k => k.id === updated.id ? updated : k)), user)
        return { body: {}, cookies: [this.session(id)] }
      })
    }
    check(active())
    if (action === 'resetPasskeys') {
      check(keys.length)
      this.verify(user, input.code)
      // Removing the last key re-enables device-only resume. Do not downgrade other bindings.
      transaction(db, () => {
        db.prepare('DELETE FROM devices WHERE user=? AND id<>?').run(user, id)
        db.prepare("UPDATE users SET keys='[]' WHERE user=?").run(user)
      })
      return { body: {} }
    }
    if (action === 'rotateRecovery') {
      this.verify(user, input.code)
      const recovery = token()
      db.prepare('UPDATE users SET recovery=? WHERE user=?').run(digest(recovery), user)
      return { body: { recovery } }
    }
    if (action === 'registerOptions') {
      check(keys.length < 12 && this.passkeys.enabled)
      this.verify(user, input.code)
      return { body: await this.passkeys.registerOptions(user, keys, `${user}:${sessionHash}`) }
    }
    if (action === 'register') {
      const key = await this.passkeys.register(`${user}:${sessionHash}`, input.response)
      check(active() && current()?.keys === device.keys && !keys.some(k => k.id === key.id))
      db.prepare('UPDATE users SET keys=? WHERE user=?').run(JSON.stringify([...keys, key]), user)
    } else if (action === 'logout') {
      db.prepare('UPDATE devices SET session=NULL,deadline=NULL WHERE id=?').run(id)
      return { body: {}, cookies: [clear[1]] }
    } else if (action === 'revoke') {
      check(db.prepare('DELETE FROM devices WHERE user=? AND id=?').run(user, text(input.id)).changes)
      if (input.id === id) return { body: {}, cookies: clear }
    } else if (action === 'subscribe') {
      const project = text(input.id)
      check(typeof input.subscribed === 'boolean' && this.projects().some(p => p.id === project))
      db.prepare(input.subscribed ? 'INSERT OR IGNORE INTO subscriptions VALUES(?,?)' :
        'DELETE FROM subscriptions WHERE user=? AND project=?').run(user, project)
    } else throw new Error('Denied')
    return { body: {} }
  }
}
