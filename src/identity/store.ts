import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { transaction } from '../utils/sqlite.ts'

export const token = () => randomBytes(32).toString('base64url')
export const digest = (text: string) => createHash('sha256').update(text).digest('hex')

// Instance state only. Never infer a user from a legacy session, node or owner credential.
export function openIdentityStore(home: string) {
  const directory = join(home, 'identity')
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const db = new DatabaseSync(join(directory, 'users.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout=2000')
    // Serialize simultaneous CLI/server opens before reading the schema version.
    // Closing this connection on error rolls back the entire migration.
    db.exec('BEGIN IMMEDIATE')
    const version = db.prepare('PRAGMA user_version').get()!.user_version
    if (typeof version !== 'number' || ![0, 1, 2, 3, 4, 5].includes(version)) throw new Error('Unsupported identity database version')
    if (version === 0) db.exec(`
      CREATE TABLE users(user TEXT PRIMARY KEY, recovery TEXT);
      CREATE TABLE subscriptions(user TEXT NOT NULL REFERENCES users(user), project TEXT NOT NULL, PRIMARY KEY(user, project));
    `)
    if (version === 1 || version === 2) {
      // Keep users (including enrollment order), subscriptions and conversation ownership.
      // Never turn legacy cookies or old multi-factor recovery material into a single factor.
      db.exec(`DROP TABLE devices; DROP TABLE invitations;
        ALTER TABLE users DROP COLUMN seed;
        ALTER TABLE users DROP COLUMN lastStep;
        ALTER TABLE users DROP COLUMN keys;
        ALTER TABLE users DROP COLUMN failures;
        ALTER TABLE users DROP COLUMN untilMs;
        ALTER TABLE users DROP COLUMN recovery;
        ALTER TABLE users ADD COLUMN recovery TEXT;`)
    }
    if (version < 3) db.exec(`
      CREATE TABLE invitations(user TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, reset INTEGER NOT NULL);
      CREATE TABLE devices(id TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(user), label TEXT NOT NULL,
        publicKey TEXT UNIQUE NOT NULL, session TEXT UNIQUE, deadline INTEGER);
      CREATE INDEX devices_user ON devices(user);
      PRAGMA user_version=3;
    `)
    if (version < 2) db.exec(`
      CREATE TABLE team_settings(id INTEGER PRIMARY KEY CHECK(id=1), initial_user TEXT NOT NULL REFERENCES users(user));
      CREATE TABLE team_owners(project TEXT NOT NULL, session TEXT NOT NULL, user TEXT NOT NULL REFERENCES users(user),
        origin TEXT NOT NULL CHECK(origin IN ('member','legacy')), PRIMARY KEY(project, session));
      CREATE TABLE team_personal(project TEXT NOT NULL, user TEXT NOT NULL REFERENCES users(user), session TEXT NOT NULL,
        read_at INTEGER, following INTEGER CHECK(following IN (0,1)), PRIMARY KEY(project, user, session));
    `)
    if (version < 4) db.exec(`
      CREATE TABLE IF NOT EXISTS child_members(
        id TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(user), node TEXT UNIQUE NOT NULL,
        device TEXT NOT NULL, fingerprint TEXT NOT NULL, credential TEXT NOT NULL, offer TEXT NOT NULL UNIQUE
      );
      CREATE INDEX IF NOT EXISTS child_members_user ON child_members(user);
      CREATE TABLE IF NOT EXISTS child_approvals(
        offer TEXT PRIMARY KEY, user TEXT NOT NULL, kind TEXT NOT NULL, node TEXT NOT NULL,
        device TEXT NOT NULL, fingerprint TEXT NOT NULL, credential TEXT NOT NULL, source TEXT
      );
      PRAGMA user_version=4;
    `)
    if (version < 5) db.exec(`
      CREATE TABLE IF NOT EXISTS profiles(user TEXT PRIMARY KEY REFERENCES users(user), display_name TEXT NOT NULL,
        normalized TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS portal_only(user TEXT PRIMARY KEY REFERENCES users(user));
      CREATE TABLE IF NOT EXISTS portal_tickets(hash TEXT PRIMARY KEY REFERENCES invitations(hash) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS default_owner(id INTEGER PRIMARY KEY CHECK(id=1), user TEXT NOT NULL REFERENCES users(user),
        migrated INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS legacy_children(id TEXT PRIMARY KEY REFERENCES child_members(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS legacy_reads(project TEXT PRIMARY KEY);
      PRAGMA user_version=5;
    `)
    db.exec('COMMIT')
    return db
  } catch (error) { db.close(); throw error }
}

/** Local operator only. Reissuing an unclaimed invitation invalidates the previous ticket. */
export function invite(db: DatabaseSync, user: string, mode: 'join' | 'recover' = 'join') {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(user)) throw new Error('Expected a lowercase account name')
  const ticket = token()
  transaction(db, () => {
    const exists = db.prepare('SELECT 1 FROM users WHERE user=?').get(user)
    if (mode === 'recover') {
      if (!exists) throw new Error('Unknown account')
      db.prepare('DELETE FROM devices WHERE user=?').run(user)
      db.prepare('DELETE FROM child_members WHERE user=?').run(user)
      db.prepare('UPDATE users SET recovery=NULL WHERE user=?').run(user)
    } else if (exists || db.prepare('SELECT 1 FROM profiles WHERE normalized=?').get(user)) {
      throw new Error('Account already enrolled or name in use')
    }
    db.prepare('INSERT OR REPLACE INTO invitations VALUES(?,?,?,?)').run(user, digest(ticket), Date.now() + 600_000, Number(mode === 'recover'))
  })
  return ticket
}
