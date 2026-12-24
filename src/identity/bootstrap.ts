import { openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'
import type { MemberDevices } from './member-devices.ts'

/** Main startup only. A portal account (even one named admin) is never proof of ownership. */
export function bootstrapIdentity(home: string): TeamStore {
  const db = openIdentityStore(home)
  try {
    const team = new TeamStore(db)
    db.exec('BEGIN IMMEDIATE')
    if (!team.initial()) {
      // An unclaimed invitation is not an account. Never leave a ticket outstanding
      // for the reserved admin identity on a Main with no enrolled accounts.
      db.exec(`DELETE FROM invitations WHERE user='admin' AND NOT EXISTS(SELECT 1 FROM users);
        INSERT INTO portal_only SELECT user FROM users;
        INSERT INTO portal_tickets SELECT hash FROM invitations WHERE reset=0;`)
      const taken = db.prepare(`SELECT 1 FROM users WHERE user=? UNION ALL SELECT 1 FROM invitations WHERE user=?
        UNION ALL SELECT 1 FROM profiles WHERE normalized=?`)
      let user = 'admin'
      for (let n = 2; taken.get(user, user, user); n++) user = `admin-${n}`
      db.prepare('INSERT INTO users(user) VALUES(?)').run(user)
      db.prepare('INSERT INTO team_settings(id,initial_user) VALUES(1,?)').run(user)
      // Distinguish bootstrapped owners from existing teams, including teams led by admin.
      db.prepare('INSERT INTO default_owner(id,user) VALUES(1,?)').run(user)
    }
    db.exec('COMMIT')
    return team
  } catch (error) { db.close(); throw error }
}

/** Run once the registry snapshot is restored, before accepting new approvals. */
export function migrateLegacyChildren(devices: MemberDevices): void {
  devices.migrateLegacy()
}
