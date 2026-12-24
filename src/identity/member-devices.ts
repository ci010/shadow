import { randomUUID } from 'node:crypto'
import type { ApprovedNodeV1, MemberOffer, PendingPairingV1 } from '../cluster/contracts.ts'
import type { MainCluster } from '../cluster/main-cluster.ts'
import { transaction } from '../utils/sqlite.ts'
import type { TeamStore } from './team-store.ts'

export type Principal = { id: string; user: string }

/** A personal binding is NOT a device grant. Require both the approved registry
 * credential and the exact SQLite association; neither alone grants a session. */
export class MemberDevices {
  constructor(private readonly team: TeamStore, private readonly cluster: () => MainCluster,
    private readonly endpoint: () => string | null) {}

  main(): Principal { return { id: 'main', user: this.team.initial()! } }

  migrateLegacy(): void {
    const db = this.team.db
    transaction(db, () => {
      // Commit even an empty snapshot. Losing a binding (unlink/recovery) must be permanent.
      const owner = db.prepare(`UPDATE default_owner SET migrated=1 WHERE migrated=0
        AND user=(SELECT initial_user FROM team_settings) RETURNING user`).get()
      if (!owner) return
      const bind = db.prepare(`INSERT INTO child_members(id,user,node,device,credential,fingerprint,offer)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(node) DO NOTHING`)
      for (const node of this.cluster().registry.listNodes()) {
        if (node.state !== 'approved' || !node.devicePublicKey || !node.credentialId) continue
        if (db.prepare('SELECT 1 FROM child_approvals WHERE node=?').get(node.nodeId)) continue
        const id = `child:${randomUUID()}`
        if (bind.run(id, owner.user, node.nodeId, node.deviceId, node.credentialId,
          node.deviceIdentityFingerprint, `legacy:${randomUUID()}`).changes) {
          db.prepare('INSERT INTO legacy_children VALUES(?)').run(id)
        }
      }
    })
  }

  legacyChildren() {
    const migrated = this.team.db.prepare('SELECT 1 FROM legacy_children WHERE id=?')
    return this.linked().filter(d => migrated.get(d.id))
  }

  legacyOwner(actor: Principal): boolean {
    if (actor.id === 'main') return !!this.team.db.prepare('SELECT 1 FROM default_owner WHERE user=?').get(actor.user)
    return actor.user === this.main().user && !!this.team.db.prepare('SELECT 1 FROM legacy_children WHERE id=?').get(actor.id)
  }

  child(node: ApprovedNodeV1): Principal | undefined {
    if (!this.team.db.isOpen || node.state !== 'approved') return
    const row = this.team.db.prepare(`SELECT id,user FROM child_members
      WHERE node=? AND device=? AND credential=? AND fingerprint=?`)
      .get(node.nodeId, node.deviceId, node.credentialId, node.deviceIdentityFingerprint)
    if (row) return { id: String(row.id), user: String(row.user) }
  }

  private linked() {
    return this.cluster().registry.listNodes().flatMap(node => {
      if (node.state !== 'approved') return []
      const member = this.child(node)
      return member ? [{ ...member, node: node.nodeId, label: node.displayName }] : []
    })
  }

  list = (): Record<string, string> => Object.fromEntries(this.linked().map(d => [d.node, d.user]))

  devices(user: string) {
    const result = this.linked().filter(d => d.user === user).map(({ id, label }) => ({ id, label, kind: 'child' }))
    if (user === this.main().user) result.unshift({ id: 'main', label: 'Main', kind: 'main' })
    return result
  }

  active({ id, user }: Principal): boolean {
    if (!this.team.db.isOpen || !this.team.admitted(user)) return false
    if (id === 'main') return this.main().user === user
    if (id.startsWith('child:')) return this.linked().some(d => d.id === id && d.user === user)
    return !!this.team.db.prepare('SELECT 1 FROM devices WHERE id=? AND user=?').get(id, user)
  }

  live = (offer: MemberOffer) => offer.kind === 'existing'
    ? this.active({ user: offer.user, id: offer.source })
    : offer.source === undefined || this.active({ user: offer.invitedBy, id: offer.source })

  approve = (pending: PendingPairingV1, commit: () => void): void => {
    const { member, nodeId, deviceId, credentialId, deviceIdentityFingerprint, offerId } = pending
    if (!member || !credentialId || !/^[a-z][a-z0-9_-]{0,31}$/.test(member.user)) throw new Error('Invalid member')
    this.settle()
    const db = this.team.db
    transaction(db, () => {
      if (member.kind === 'existing' && (!pending.memberSource || !this.active({ user: member.user, id: pending.memberSource }))) {
        throw new Error('Inactive member device')
      }
      const exists = !!db.prepare('SELECT 1 FROM users WHERE user=?').get(member.user)
      if (exists !== (member.kind === 'existing') || (!exists && db.prepare('SELECT 1 FROM profiles WHERE normalized=?').get(member.user))) {
        throw new Error('Member conflict')
      }
      // Save only an intent until the registry has durably approved the device.
      // An unsuccessful snapshot must not reserve a username or grant access.
      db.prepare(`INSERT INTO child_approvals(offer,user,kind,node,device,fingerprint,credential,source)
        VALUES(?,?,?,?,?,?,?,?)`).run(offerId, member.user, member.kind, nodeId, deviceId,
          deviceIdentityFingerprint, credentialId, pending.memberSource ?? null)
      commit()
      // A revoked credential must never inherit a previous personal grant,
      // even if association finalization needs to be resumed at the next boot.
      db.prepare('DELETE FROM child_members WHERE node=?').run(nodeId)
    })
  }

  // Called on boot and inside the serialized approval queue, never mid-save.
  // A crash before rename leaves a pending offer; after rename it leaves the
  // exact approved credential. Reconcile only that credential, never a name.
  settle = (): void => {
    const db = this.team.db
    const nodes = this.cluster().registry.listNodes()
    transaction(db, () => {
      for (const row of db.prepare('SELECT * FROM child_approvals').all()) {
        const approved = nodes.some(n => n.state === 'approved' && n.nodeId === row.node && n.deviceId === row.device &&
          n.credentialId === row.credential && n.deviceIdentityFingerprint === row.fingerprint)
        db.prepare('DELETE FROM child_approvals WHERE offer=?').run(row.offer)
        if (!approved) continue
        // The registry only permits the exact revoked identity to re-pair.
        db.prepare('DELETE FROM child_members WHERE node=?').run(row.node)
        if (row.kind === 'new') {
          // The source is the exact, non-reusable Child binding, not the applicant.
          // It can disappear while the registry snapshot is being saved.
          if (row.source !== null && !this.linked().some(d => d.id === row.source)) continue
          if (db.prepare('SELECT 1 FROM profiles WHERE normalized=?').get(row.user)) continue
          if (!db.prepare('INSERT OR IGNORE INTO users(user) VALUES(?)').run(row.user).changes) continue
          db.prepare('DELETE FROM invitations WHERE user=?').run(row.user)
        } else if (!this.active({ user: String(row.user), id: String(row.source) })) continue
        db.prepare(`INSERT INTO child_members(id,user,node,device,credential,fingerprint,offer)
          VALUES(?,?,?,?,?,?,?)`).run(`child:${randomUUID()}`, row.user, row.node, row.device, row.credential, row.fingerprint, row.offer)
      }
    })
  }

  canInvite() { return !!this.endpoint() }

  private readonly recent = new Map<string, { count: number; until: number }>()
  async invite(actor: Principal, kind: 'existing' | 'new' = 'existing') {
    const endpoint = this.endpoint(), cluster = this.cluster()
    if (!endpoint || !cluster.createMemberOffer || !this.active(actor)) throw new Error('Device networking unavailable')
    const now = Date.now()
    for (const [user, limit] of this.recent) if (limit.until <= now) this.recent.delete(user)
    const limit = this.recent.get(actor.user) ?? { count: 0, until: now + 60_000 }
    if (limit.count >= 5) throw new Error('Wait before creating another invitation')
    limit.count++
    this.recent.set(actor.user, limit)
    const offer = await cluster.createMemberOffer(kind === 'new'
      ? { kind, invitedBy: actor.user, source: actor.id }
      : { kind, user: actor.user, source: actor.id })
    if (!this.active(actor) || this.endpoint() !== endpoint) throw new Error('Device changed')
    return { invitation: 'shadow-child:v1:' + Buffer.from(JSON.stringify({ ...offer, endpoint })).toString('base64'),
      expiresAt: offer.expiresAt }
  }
}
