import { newChatSessionId } from './new-chat.ts'
import { DatabaseSync } from 'node:sqlite'

interface Binding {
  run: string
  job: string
  published: string
  target: string
  created: number
  replacement?: string | null
}
interface Intent {
  run: string
  target: string
  digest: string
  status: 'dispatching' | 'admitted' | 'recorded'
}

/** A Project-local, single Web owner journal independent of the choice of
 * session store. Never stores message bodies, report excerpts or paths. The
 * binding survives target deletion; old send IDs never address its replacement. */
export class AutomationReplyLedger {
  private readonly db: DatabaseSync
  constructor(filename: string, private readonly project: string, private readonly occupied: (id: string) => unknown) {
    this.db = new DatabaseSync(filename)
    try {
      this.db.exec(`PRAGMA busy_timeout=1000;
        CREATE TABLE IF NOT EXISTS discussions (
          project TEXT NOT NULL, run TEXT NOT NULL, job TEXT NOT NULL, published TEXT NOT NULL,
          target TEXT NOT NULL UNIQUE, created INTEGER NOT NULL DEFAULT 0, replacement TEXT,
          PRIMARY KEY(project, run)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sends (
          project TEXT NOT NULL, request TEXT NOT NULL, run TEXT NOT NULL, target TEXT NOT NULL,
          digest TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('dispatching','admitted','recorded')),
          PRIMARY KEY(project, request)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS sends_target ON sends(project, target);`)
    } catch (error) { this.db.close(); throw error }
  }

  binding(run: string) {
    return this.db.prepare('SELECT run,job,published,target,created,replacement FROM discussions WHERE project=? AND run=?')
      .get(this.project, run) as unknown as Binding | undefined
  }

  /** Atomic reservation before creating a session; after a crash an unfinished
   * reservation is retried with the same ID, not a second empty conversation. */
  reserve(run: string, job: string, published: string, replace?: string): Binding {
    const target = newChatSessionId(id => this.occupied(id) || this.db.prepare(
      'SELECT 1 FROM discussions WHERE target=? OR replacement=? LIMIT 1').get(id, id))
    if (replace) {
      this.db.prepare('UPDATE discussions SET replacement=COALESCE(replacement,?) WHERE project=? AND run=? AND target=?')
        .run(target, this.project, run, replace)
      const reserved = this.binding(run)
      if (reserved?.target !== replace || !reserved.replacement) throw new Error('Discussion changed during replacement')
      return { ...reserved, target: reserved.replacement, created: 0 }
    } else {
      this.db.prepare('INSERT INTO discussions(project,run,job,published,target) VALUES(?,?,?,?,?) ON CONFLICT(project,run) DO NOTHING')
        .run(this.project, run, job, published, target)
    }
    return this.binding(run)!
  }

  created(target: string) {
    if (!this.db.prepare(`UPDATE discussions SET created=1,target=?,replacement=NULL
      WHERE project=? AND (replacement=? OR (target=? AND created=0))`).run(target, this.project, target, target).changes) {
      throw new Error('Automation discussion changed before admission')
    }
  }

  intent(id: string) {
    return this.db.prepare('SELECT run,target,digest,status FROM sends WHERE project=? AND request=?')
      .get(this.project, id) as unknown as Intent | undefined
  }

  pending(target: string) {
    return this.db.prepare("SELECT request,digest FROM sends WHERE project=? AND target=? AND status!='recorded'")
      .all(this.project, target) as unknown as { request: string; digest: string }[]
  }

  recorded(target: string) {
    return !!this.db.prepare("SELECT 1 FROM sends WHERE project=? AND target=? AND status='recorded' LIMIT 1").get(this.project, target)
  }

  begin(id: string, run: string, target: string, digest: string) {
    return !!this.db.prepare(`INSERT INTO sends VALUES(?,?,?,?,?,'dispatching') ON CONFLICT(project,request) DO NOTHING`)
      .run(this.project, id, run, target, digest).changes
  }

  rejected(id: string) {
    this.db.prepare("DELETE FROM sends WHERE project=? AND request=? AND status='dispatching'").run(this.project, id)
  }

  confirm(id: string, status: 'admitted' | 'recorded') {
    this.db.prepare('UPDATE sends SET status=? WHERE project=? AND request=?').run(status, this.project, id)
  }

  close() { if (this.db.isOpen) this.db.close() }
}
