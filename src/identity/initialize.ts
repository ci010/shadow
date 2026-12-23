import { mkdirSync, readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { transaction } from '../utils/sqlite.ts'
import { openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'

/** Desktop one-shot IPC only. Never interpret a saved config as consent. */
export function initializeNewTeam(request: unknown): void {
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).length !== 3
    || !('home' in request) || typeof request.home !== 'string' || !isAbsolute(request.home)
    || !('user' in request) || typeof request.user !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(request.user)
    || !('confirmation' in request) || request.confirmation !== `确认开通方案C ${request.user}`) {
    throw new Error('Invalid team initialization request')
  }
  const { home, user } = request
  // Claim identity exclusively before opening SQLite: even a concurrent wizard
  // or an existing but unenrolled store must not be opened or migrated here.
  if (readdirSync(home).length) throw new Error('Team setup requires an empty Main directory')
  mkdirSync(join(home, 'identity'), { mode: 0o700 })
  const db = openIdentityStore(home)
  try {
    transaction(db, () => {
      if (readdirSync(home).some(name => name !== 'identity') || db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
        throw new Error('Main already initialized')
      }
      db.prepare('INSERT INTO users(user) VALUES(?)').run(user)
      new TeamStore(db).enable(user)
    })
  } finally { db.close() }
}
