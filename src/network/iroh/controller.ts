import { DatabaseSync } from 'node:sqlite'
import type { Connection } from '@number0/iroh'
import type { MainCluster, MainClusterOptions } from '../../cluster/main-cluster.ts'
import { hashTicket, RelayRevisionConflict, type relayAdmin } from './admission.ts'

/** One writer per private relay. The durable Shadow registry is authoritative;
 * the small journal tracks monotonically numbered deliveries, not node approvals. */
export class RelayController {
  private readonly db: DatabaseSync
  private readonly mainId: string
  private readonly admin: ReturnType<typeof relayAdmin>
  private readonly requests = new WeakMap<Request, string>()
  private readonly connections = new Map<Connection, string>()
  private readonly abort = new AbortController()
  private cluster?: MainCluster
  private unsubscribe?: () => void
  private running?: Promise<void>
  private retry?: NodeJS.Timeout
  private delay = 1000
  private dirty = false
  private synced?: string
  private failure = false
  private forceSync = false
  private conflict?: RelayRevisionConflict

  constructor(dbPath: string, mainId: string, admin: ReturnType<typeof relayAdmin>) {
    if (!/^[a-f0-9]{64}$/.test(mainId)) throw new Error('Invalid Main endpoint ID')
    this.mainId = mainId
    this.admin = admin
    this.db = new DatabaseSync(dbPath)
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS relay_state (
        id INTEGER PRIMARY KEY CHECK (id=1), main TEXT NOT NULL, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS issued (
          hash TEXT PRIMARY KEY, offer TEXT NOT NULL, discard_after INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0);`)
      this.db.prepare('INSERT OR IGNORE INTO relay_state VALUES(1,?,0)').run(mainId)
      if (this.db.prepare('SELECT main FROM relay_state').get()?.main !== mainId) throw new Error('Relay journal belongs to a different Main')
    } catch (error) { this.db.close(); throw error }
  }

  readonly pairing: NonNullable<MainClusterOptions['irohPairing']> = {
    peer: request => this.requests.get(request),
    issue: async (offer, signal, ticket) => {
      if (!this.cluster || this.abort.signal.aborted || this.conflict || !this.synced) throw new Error('Relay is offline')
      const hash = hashTicket(ticket)
      // On a restart the PIN store is lost. Cancel unsubmitted tickets; keep pending requests.
      this.db.prepare('INSERT INTO issued(hash,offer,discard_after) VALUES(?,?,?)')
        .run(hash, offer.offerId, Date.parse(offer.expiresAt) + 10 * 60_000)
      try {
        return await this.admin.invite(offer, this.mainId, ticket, AbortSignal.any([signal, this.abort.signal]))
      } catch (error) {
        if (!this.abort.signal.aborted) this.cancel(hash)
        throw error
      }
    },
    rejected: hash => this.cancel(hash),
  }

  private cancel(hash: string) {
    if (this.abort.signal.aborted) return
    this.db.prepare('UPDATE issued SET cancelled=1 WHERE hash=?').run(hash)
    this.schedule()
  }

  attach(cluster: MainCluster) {
    if (this.cluster || this.abort.signal.aborted) throw new Error('Relay controller already attached or closed')
    this.cluster = cluster
    this.unsubscribe = cluster.observeInventory(() => this.schedule())
    this.schedule()
  }

  /** Caller must pass the Request object it dispatches, never a header or user-provided id. */
  attestPresentation(request: Request, connection: Connection) {
    if (this.abort.signal.aborted || !this.cluster || request.method !== 'POST' || new URL(request.url).pathname !== '/pair/v1/present') {
      throw new Error('Invalid Iroh presentation')
    }
    const id = connection.remoteId().toString()
    if (id === this.mainId) throw new Error('Unexpected Main peer')
    this.requests.set(request, id)
  }

  /** Network identity is an extra requirement. Existing device grants/challenges still apply. */
  trackApproved(connection: Connection, nodeId: string) {
    const id = connection.remoteId().toString()
    const node = this.cluster?.registry.listNodes().find(n => n.nodeId === nodeId)
    if (this.abort.signal.aborted || node?.state !== 'approved' || node.irohEndpointId !== id) {
      connection.close(1n, Buffer.from('Not approved'))
      throw new Error('Iroh peer does not match approved node')
    }
    if (this.connections.has(connection)) return
    this.connections.set(connection, id)
    const remove = () => { this.connections.delete(connection) }
    void connection.closed().then(remove, remove)
  }

  get status() {
    if (this.abort.signal.aborted) return 'closed'
    if (this.conflict) return 'conflict'
    return this.failure ? 'retrying' : this.running ? 'syncing' : 'idle'
  }

  private approved() {
    const ids = new Set([this.mainId])
    for (const n of this.cluster!.registry.listNodes()) {
      if (n.state === 'approved' && n.irohEndpointId) ids.add(n.irohEndpointId)
    }
    return ids
  }

  private schedule() {
    if (this.abort.signal.aborted) return
    // Network I/O must never delay local disconnection, even when a previous sync is blocked.
    const approved = this.approved()
    for (const [conn, id] of this.connections) {
      if (!approved.has(id)) {
        this.connections.delete(conn)
        conn.close(1n, Buffer.from('Device revoked'))
      }
    }
    if (this.conflict) return
    this.dirty = true
    if (this.running) return
    clearTimeout(this.retry)
    this.running = this.drain().finally(() => {
      this.running = undefined
      if (this.abort.signal.aborted) return
      if (this.dirty) this.schedule()
      else if (this.failure) {
        this.retry = setTimeout(() => this.schedule(), this.delay).unref()
        this.delay = Math.min(this.delay * 2, 30_000)
      }
    })
  }

  async reconcile() {
    if (!this.cluster || this.abort.signal.aborted) throw new Error('Relay is offline')
    this.forceSync = true
    this.schedule()
    while (this.running) await this.running
    if (this.conflict) throw this.conflict
    if (this.failure || this.abort.signal.aborted) throw new Error('Relay reconciliation incomplete')
  }

  private async drain() {
    const signal = this.abort.signal
    while (this.dirty && !signal.aborted) {
      this.dirty = false
      try {
        const ids = [...this.approved()].sort()
        const snapshot = JSON.stringify(ids)
        if (this.forceSync || this.synced !== snapshot) {
          this.forceSync = false
          // Reserve before sending. A lost response may be a successful write; never
          // assume the previous list is current, including after a quick revoke.
          this.synced = undefined
          const row = this.db.prepare('UPDATE relay_state SET revision=revision+1 WHERE id=1 RETURNING revision').get()!
          try {
            await this.admin.sync(Number(row.revision), ids, signal)
          } catch (error) {
            // A conflict definitively rejected this revision. Restarting must not
            // silently increment past it and overwrite a more recent authorization list.
            if (error instanceof RelayRevisionConflict) {
              this.db.prepare('UPDATE relay_state SET revision=revision-1 WHERE revision=?').run(row.revision)
            }
            throw error
          }
          this.synced = snapshot
        }
        signal.throwIfAborted()
        const registry = this.cluster!.registry
        const active = new Set(registry.exportSnapshot(new Date()).offers.map(o => o.offerId))
        for (const p of registry.getPending()) active.add(p.offerId)
        this.db.prepare('DELETE FROM issued WHERE discard_after<=?').run(Date.now())
        for (const row of this.db.prepare('SELECT * FROM issued').all()) {
          if (this.dirty) break
          if (!row.cancelled && active.has(String(row.offer))) continue
          await this.admin.cancel(String(row.hash), signal)
          this.db.prepare('DELETE FROM issued WHERE hash=?').run(row.hash)
        }
        this.failure = false
        this.delay = 1000
      } catch (error) {
        // Do not advance through another writer's sequence by retrying stale snapshots.
        if (error instanceof RelayRevisionConflict) {
          this.conflict = error
          this.dirty = false
          this.failure = false
          return
        }
        this.failure = true
      }
    }
  }

  async close() {
    this.abort.abort()
    this.unsubscribe?.()
    clearTimeout(this.retry)
    for (const conn of this.connections.keys()) conn.close(0n, Buffer.from('Main shutdown'))
    this.connections.clear()
    await this.running
    if (this.db.isOpen) this.db.close()
  }
}
