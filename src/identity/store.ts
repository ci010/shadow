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
    if (version !== 0 && version !== 1 && version !== 2) throw new Error('Unsupported identity database version')
    if (version === 0) db.exec(`
      CREATE TABLE invitations(user TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE users(user TEXT PRIMARY KEY, seed TEXT NOT NULL, recovery TEXT NOT NULL, lastStep INTEGER NOT NULL,
        keys TEXT NOT NULL DEFAULT '[]', failures INTEGER NOT NULL DEFAULT 0, untilMs INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE devices(id TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(user), label TEXT NOT NULL,
        hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, session TEXT, deadline INTEGER);
      CREATE TABLE subscriptions(user TEXT NOT NULL REFERENCES users(user), project TEXT NOT NULL, PRIMARY KEY(user, project));
    `)
    if (version < 2) db.exec(`
      CREATE TABLE team_settings(id INTEGER PRIMARY KEY CHECK(id=1), initial_user TEXT NOT NULL REFERENCES users(user));
      CREATE TABLE team_owners(project TEXT NOT NULL, session TEXT NOT NULL, user TEXT NOT NULL REFERENCES users(user),
        origin TEXT NOT NULL CHECK(origin IN ('member','legacy')), PRIMARY KEY(project, session));
      CREATE TABLE team_personal(project TEXT NOT NULL, user TEXT NOT NULL REFERENCES users(user), session TEXT NOT NULL,
        read_at INTEGER, following INTEGER CHECK(following IN (0,1)), PRIMARY KEY(project, user, session));
      PRAGMA user_version=2;
    `)
    db.exec('COMMIT')
    return db
  } catch (error) { db.close(); throw error }
}

/** Local operator only. Reissuing an unclaimed invitation invalidates the previous ticket. */
export function invite(db: DatabaseSync, user: string) {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(user)) throw new Error('Expected a lowercase account name')
  const ticket = token()
  transaction(db, () => {
    if (db.prepare('SELECT 1 FROM users WHERE user=?').get(user)) throw new Error('Account already enrolled')
    db.prepare('INSERT OR REPLACE INTO invitations VALUES(?,?,?)').run(user, digest(ticket), Date.now() + 600_000)
  })
  return ticket
}
