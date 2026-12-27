import { DatabaseSync } from 'node:sqlite'
import type { Connection } from '@number0/iroh'
import type { MainCluster, MainClusterOptions } from '../../cluster/main-cluster.ts'
import { encodeInvitation, hashTicket, RelayRevisionConflict, type relayAdmin } from './admission.ts'

interface DeviceOptions {
  phonePeers?: () => string[]
  mainId: string
  addresses: () => string[]
  relay?: { admin: ReturnType<typeof relayAdmin>; dbPath: string; advertised?: () => boolean }
}

export function createDeviceController(options: DeviceOptions) {
  return new DeviceController(options.mainId, options.addresses, options.relay, options.phonePeers)
}

/** One writer per private relay. The durable Shadow registry is authoritative;
 * the small journal tracks monotonically numbered deliveries, not node approvals. */
export class DeviceController {
  private db?: DatabaseSync
  private readonly mainId: string
  private readonly addresses?: () => string[]
  private admin?: ReturnType<typeof relayAdmin>
  private advertised?: () => boolean
  private readonly requests = new WeakMap<Request, string>()
  private readonly connections = new Map<Connection, string>()
  private readonly abort = new AbortController()
  private cluster?: MainCluster
  private suspended = false
  private unsubscribe?: () => void
  private running?: Promise<void>
  private retirement?: Promise<void>
  private readonly reservations = new Set<Promise<string>>()
  private retry?: NodeJS.Timeout
  private delay = 1000
  private dirty = false
  private synced?: string
  private failure = false
  private forceSync = false
  private conflict?: RelayRevisionConflict

  constructor(mainId: string, addresses?: () => string[], relay?: DeviceOptions['relay'], private readonly phonePeers?: () => string[]) {
    if (!/^[a-f0-9]{64}$/.test(mainId)) throw new Error('Invalid Main endpoint ID')
    this.mainId = mainId
    this.addresses = addresses
    if (relay) this.prepareRelay(relay).commit()
  }

  /** Stage without scheduling deliveries: inventory changes must still revoke
   * tracked connections, but cannot write the roster before settings commit. */
  prepareRelay(relay: NonNullable<DeviceOptions['relay']>) {
    if (this.db || this.abort.signal.aborted) throw new Error('Relay already configured or closed')
    const db = new DatabaseSync(relay.dbPath)
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS relay_state (
        id INTEGER PRIMARY KEY CHECK (id=1), main TEXT NOT NULL, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS issued (
          hash TEXT PRIMARY KEY, offer TEXT NOT NULL, discard_after INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0);`)
      db.prepare('INSERT OR IGNORE INTO relay_state VALUES(1,?,0)').run(this.mainId)
      if (db.prepare('SELECT main FROM relay_state').get()?.main !== this.mainId) throw new Error('Relay journal belongs to a different Main')
    } catch (error) { db.close(); throw error }
    return {
      commit: () => {
        if (this.db || !db.isOpen || this.abort.signal.aborted) throw new Error('Invalid relay transaction')
        this.db = db
        this.admin = relay.admin
        this.advertised = relay.advertised
      },
      discard: () => { if (this.db !== db && db.isOpen) db.close() },
    }
  }

  get rosterReady() {
    return !!this.synced && !this.failure && !this.conflict && !this.retirement && !this.abort.signal.aborted
  }

  readonly pairing: NonNullable<MainClusterOptions['irohPairing']> = {
    peer: request => this.requests.get(request),
    issue: async (offer, signal, ticket) => {
      const stop = AbortSignal.any([signal, this.abort.signal])
      stop.throwIfAborted()
      if (!this.cluster || this.suspended) throw new Error('Device controller is not available')
      const addresses = this.addresses?.() ?? []
      const local = () => encodeInvitation(offer, { kind: 'iroh', endpointId: this.mainId, addresses })
      if (!this.db || !this.admin || !this.rosterReady || this.advertised?.() === false) {
        if (!addresses.length) throw new Error('Relay is offline and no LAN address is available')
        return local()
      }
      const hash = hashTicket(ticket)
      // On a restart the PIN store is lost. Cancel unsubmitted tickets; keep pending requests.
      this.db.prepare('INSERT INTO issued(hash,offer,discard_after) VALUES(?,?,?)')
        .run(hash, offer.offerId, Date.parse(offer.expiresAt) + 10 * 60_000)
      const reservation = this.admin.invite(offer, this.mainId, ticket, stop, addresses)
      this.reservations.add(reservation)
      try {
        const invitation = await reservation
        stop.throwIfAborted()
        if (this.retirement) throw new Error('Relay retiring')
        return invitation
      } catch (error) {
        if (!this.abort.signal.aborted) this.cancel(hash)
        stop.throwIfAborted()
        if (addresses.length) return local()
        throw error
      } finally { this.reservations.delete(reservation) }
    },
    rejected: hash => this.cancel(hash),
  }

  private cancel(hash: string) {
    if (this.abort.signal.aborted || !this.db) return
    this.db.prepare('UPDATE issued SET cancelled=1 WHERE hash=?').run(hash)
    this.schedule()
  }

  attach(cluster: MainCluster, suspended = false) {
    if (this.cluster || this.abort.signal.aborted) throw new Error('Relay controller already attached or closed')
    this.suspended = suspended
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
    if (!this.db || this.conflict || this.retirement) return
    this.dirty = true
    if (this.running) return
    clearTimeout(this.retry)
    this.running = this.drain().finally(() => {
      this.running = undefined
      if (this.abort.signal.aborted || this.retirement) return
      if (this.dirty) this.schedule()
      else if (this.failure) {
        this.retry = setTimeout(() => this.schedule(), this.delay).unref()
        this.delay = Math.min(this.delay * 2, 30_000)
      }
    })
  }

  /** Only for an explicit relay change. On success stay retired until close;
   * on failure restore normal reconciliation without losing uncancelled rows. */
  async retireRelay(): Promise<void> {
    if (!this.db) return
    if (this.retirement) return this.retirement
    if (!this.cluster || this.abort.signal.aborted) throw new Error('Relay is offline')
    clearTimeout(this.retry)
    this.retirement = (async () => {
      await Promise.allSettled([...this.reservations])
      await this.running
      if (this.conflict) throw this.conflict
      this.forceSync = this.dirty = true
      await this.drain(true)
      if (this.conflict) throw this.conflict
      if (this.failure || this.abort.signal.aborted) throw new Error('Relay retirement incomplete')
    })().catch(error => {
      this.retirement = undefined
      this.schedule()
      throw error
    })
    return this.retirement
  }

  async reconcile() {
    if (!this.cluster || this.abort.signal.aborted || this.retirement) throw new Error('Relay is offline')
    this.forceSync = true
    this.schedule()
    while (this.running) await this.running
    if (this.conflict) throw this.conflict
    if (this.failure || this.abort.signal.aborted) throw new Error('Relay reconciliation incomplete')
  }

  private async drain(retire = this.suspended) {
    if (!this.admin || !this.db) return
    const signal = this.abort.signal
    while (this.dirty && !signal.aborted) {
      this.dirty = false
      try {
        // Phones belong only in the relay roster, never the device approval set.
        const ids = retire ? [] : [...new Set([...this.approved(), ...(this.phonePeers?.() ?? [])])].sort()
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
          if (!retire && !row.cancelled && active.has(String(row.offer))) continue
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
    await this.retirement?.catch(() => {})
    if (this.db?.isOpen) this.db.close()
  }
}

export class RelayController extends DeviceController {
  constructor(dbPath: string, mainId: string, admin: ReturnType<typeof relayAdmin>) {
    super(mainId, undefined, { dbPath, admin })
  }
}
