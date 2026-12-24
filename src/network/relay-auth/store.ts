import { DatabaseSync } from 'node:sqlite'

const minute = 60_000
const ticketLifetime = 5 * minute
const admissionLifetime = 10 * minute

export function openStore(path: string, clock: () => number) {
  const db = new DatabaseSync(path, { timeout: 1000 })
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL) STRICT;
      INSERT OR IGNORE INTO snapshot VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS approved (endpoint TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS tickets (
        hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0,
        endpoint TEXT, admitted_until INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ticket_expiry ON tickets(expires);
      CREATE INDEX IF NOT EXISTS temporary_grants ON tickets(endpoint, admitted_until);
    `)
    const purge = db.prepare('DELETE FROM tickets WHERE expires <= ?')
    const allowed = db.prepare(`SELECT 1 FROM approved WHERE endpoint = ?
      UNION ALL SELECT 1 FROM tickets WHERE endpoint = ? AND admitted_until > ? LIMIT 1`)
    const create = db.prepare('INSERT OR IGNORE INTO tickets(hash, expires) VALUES (?, ?)')
    const redeem = db.prepare(`UPDATE tickets SET consumed = 1, admitted_until = ?,
      endpoint = CASE WHEN NOT EXISTS (SELECT 1 FROM approved WHERE endpoint = ?) THEN ? END
      WHERE hash = ? AND consumed = 0 AND expires > ?`)
    const receipt = db.prepare('SELECT 1 FROM tickets WHERE hash=? AND endpoint=? AND admitted_until>? AND consumed=1')
    const cancel = db.prepare('UPDATE tickets SET consumed = 1, endpoint = NULL, admitted_until = NULL WHERE hash = ?')
    const revision = db.prepare('SELECT revision FROM snapshot')
    const setRevision = db.prepare('UPDATE snapshot SET revision = ?')
    const list = db.prepare('SELECT endpoint FROM approved ORDER BY endpoint')
    const approve = db.prepare('INSERT INTO approved VALUES (?)')
    let nextCleanup = 0

    function now() {
      const time = clock()
      if (!Number.isSafeInteger(time) || time < 0 || time > Number.MAX_SAFE_INTEGER - admissionLifetime) {
        throw new Error('Invalid clock')
      }
      // Keep consumed/cancelled hashes through the last possible admission.
      if (time >= nextCleanup) {
        purge.run(time - admissionLifetime)
        nextCleanup = time + minute
      }
      return time
    }
    now()

    function transaction(action: (time: number) => boolean) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = action(now())
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }

    return {
      allowed(endpoint: string) {
        return !!allowed.get(endpoint, endpoint, now())
      },
      issue(hash: string, expires: number) {
        // Tolerate modest clock skew without extending the relay's own five-minute window.
        return transaction(time => expires > time && expires <= time + ticketLifetime + 30_000 &&
          create.run(hash, Math.min(expires, time + ticketLifetime)).changes === 1)
      },
      redeem(hash: string, endpoint: string) {
        return transaction(time => redeem.run(time + admissionLifetime, endpoint, endpoint, hash, time).changes === 1)
      },
      receipt(hash: string, endpoint: string) {
        return !!receipt.get(hash, endpoint, now())
      },
      cancel(hash: string) {
        return transaction(() => {
          cancel.run(hash)
          return true
        })
      },
      sync(version: number, endpoints: string[]) {
        return transaction(() => {
          const current = Number(revision.get()!.revision)
          if (version < current) return false
          if (version === current) {
            const existing = list.all()
            return existing.length === endpoints.length && endpoints.sort().every((id, i) => id === existing[i].endpoint)
          }
          db.exec('DELETE FROM approved')
          for (const endpoint of endpoints) approve.run(endpoint)
          db.exec(`UPDATE tickets SET endpoint = NULL, admitted_until = NULL
            WHERE endpoint IN (SELECT endpoint FROM approved)`)
          setRevision.run(version)
          return true
        })
      },
      close() { db.close() },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
