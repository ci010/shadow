import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, stat } from 'node:fs/promises'
import { readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ToolNoEffectError } from '../../tools/tool.ts'

/** null is project-wide; [] is observational. Ref strings are opaque SDK names,
 * never inferred from mount paths. Sources are conservatively reserved too. */
export function operationResources(action: string, a: Record<string, unknown>): string[] | null {
  if (['list', 'branches', 'history', 'status', 'diff', 'diff_commits', 'commit_diff', 'file_history'].includes(action)) return []
  let branch: unknown
  if (typeof a.workspace === 'string') {
    try { branch = JSON.parse(Buffer.from(a.workspace.replace(/^layerfs:/, ''), 'base64url').toString()).branch } catch { /* legacy management needs broad exclusion */ }
  }
  let refs: unknown[]
  switch (action) {
    case 'mkdir': case 'rm': case 'cp': case 'mv': case 'apply': case 'blame': case 'read': case 'write': case 'search': case 'exec': refs = [branch]; break
    case 'diff_files': refs = [branch, a.rightRef]; break
    case 'branch_workspace': case 'mount': refs = [a.branch]; break
    case 'fork': case 'load': refs = [a.branch, a.ref ?? 'main']; break
    case 'merge': refs = [a.ref, a.branch, a.name]; break
    case 'publish': refs = [a.branch, 'main']; break
    case 'project_export': refs = [a.branch ?? 'main']; break
    default: return null
  }
  if (refs.some(ref => typeof ref !== 'string' || !ref)) return null
  return [...new Set(refs as string[])].sort()
}

export function resourceJournal(base: string, resource: string): string {
  return base + '.resources/' + createHash('sha256').update(resource).digest('hex') + '.jsonl'
}

// Keep reservations' existing five-column layout: the operation ledger is an
// independent durable record, NOT a reinterpretation/deletion of old resources.
const ledgerSchema = `CREATE TABLE IF NOT EXISTS coordination_operations (
 owner TEXT PRIMARY KEY, project TEXT NOT NULL, action TEXT NOT NULL,
 resources TEXT NOT NULL, journals TEXT NOT NULL,
 phase TEXT NOT NULL CHECK (phase IN ('reserved','settled','released')),
 evidence TEXT, receipt TEXT, created_at TEXT NOT NULL, settled_at TEXT, released_at TEXT
)`

interface OperationRow {
  owner: string; project: string; action: string; resources: string; journals: string
  phase: 'reserved' | 'settled' | 'released'; evidence: string | null; receipt: string | null
  created_at: string; settled_at: string | null; released_at: string | null
}

export interface ReservationSnapshot {
  owner: string; project: string; action: string; resources: string[]; journals: string[]
  phase: OperationRow['phase']
  /** Null means absent, never proof of no SDK dispatch. */
  evidence: { journal: string; text: string | null }[]
  retainedEvidence: { journal: string; text: string | null }[] | null
  receipt: unknown
  fingerprint: string
}

export interface ActiveReservation {
  readonly database: string
  readonly owner: string
  readonly project: string
  readonly action: string
  readonly resources: string[]
  readonly journals: string[]
  appendPhase(phase: string, extra?: Record<string, unknown>): Promise<void>
  release(receipt?: unknown): void
}

function readJournal(journal: string): string | null {
  try {
    if (statSync(journal).size > 1024 * 1024) throw Error('Oversized coordination evidence; inspect without releasing')
    return readFileSync(journal, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function operation(db: DatabaseSync, owner: string): OperationRow {
  const row = db.prepare('SELECT * FROM coordination_operations WHERE owner = ?').get(owner) as unknown as OperationRow | undefined
  if (!row) throw Error('Reservation has no durable operation evidence; legacy/unknown ownership requires separate investigation')
  return row
}

function pathsMatch(actual: string[], expected: string[]): boolean {
  return expected.length > 0 && new Set(expected).size === expected.length && actual.length === expected.length && actual.every(path => expected.includes(path))
}

function snapshot(db: DatabaseSync, owner: string): ReservationSnapshot {
  const row = operation(db, owner)
  const journals = JSON.parse(row.journals) as string[], resources = JSON.parse(row.resources) as string[]
  const rows = db.prepare('SELECT resource, journal, project, action FROM reservations WHERE owner = ? ORDER BY resource').all(owner) as { resource: string; journal: string; project: string; action: string }[]
  if (row.phase !== 'released' && (!pathsMatch(rows.map(r => r.journal), journals) || rows.some(r => r.project !== row.project || r.action !== row.action) || !pathsMatch(rows.map(r => r.resource), resources))) throw Error('Reservation owner/paths mismatch')
  if (row.phase === 'released' && rows.length) throw Error('Released operation still owns reservations; inspect database')
  const evidence = journals.map(journal => ({ journal, text: readJournal(journal) }))
  const state = {
    owner, project: row.project, action: row.action, resources, journals, phase: row.phase, evidence,
    retainedEvidence: row.evidence === null ? null : JSON.parse(row.evidence), receipt: row.receipt === null ? null : JSON.parse(row.receipt),
  }
  return { ...state, fingerprint: createHash('sha256').update(JSON.stringify([row, rows, evidence])).digest('hex') }
}

/**
 * TypeScript-native reservation admission (replacing the old embedded `coordinationRunner` JS string).
 * Atomically inserts durable pre-dispatch evidence in SQLite (`PRAGMA synchronous=FULL`) and
 * creates the per-resource JSONL journals with an initial `admitted` record.
 */
export async function reserveOperation(options: {
  baseJournal: string
  project: string
  action: string
  resources: string[] | null
  owner?: string
}): Promise<ActiveReservation> {
  const database = `${options.baseJournal}.sqlite`
  const owner = options.owner ?? randomUUID()
  const keys = options.resources === null ? ['*'] : options.resources.map((ref) => `branch:${ref}`)
  if (!keys.length || new Set(keys).size !== keys.length) {
    throw new ToolNoEffectError('Invalid reservation resource set.')
  }
  const journals = keys.map((key) => resourceJournal(options.baseJournal, key))
  await mkdir(dirname(database), { recursive: true })
  const db = new DatabaseSync(database)
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS reservations (resource TEXT PRIMARY KEY, owner TEXT NOT NULL, journal TEXT NOT NULL, project TEXT NOT NULL, action TEXT NOT NULL);')
    db.exec(ledgerSchema)
    db.exec('BEGIN IMMEDIATE')
    const rows = db.prepare('SELECT resource, project FROM reservations').all() as { resource: string; project: string }[]
    if (rows.some((row) => row.project !== options.project)) {
      throw new ToolNoEffectError('Coordination namespace mismatch; no SDK dispatch')
    }
    if (rows.some((row) => row.resource === '*' || keys.includes('*') || keys.includes(row.resource))) {
      throw new ToolNoEffectError('LayerFS resource busy or unreconciled; inspect retained journals, never replay or discard')
    }
    for (const path of new Set([options.baseJournal, ...journals])) {
      try {
        await stat(path)
        throw new ToolNoEffectError('Existing operation journal requires reconciliation')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
    db.prepare("INSERT INTO coordination_operations (owner,project,action,resources,journals,phase,created_at) VALUES (?,?,?,?,?,'reserved',?)")
      .run(owner, options.project, options.action, JSON.stringify(keys), JSON.stringify(journals), new Date().toISOString())
    for (let i = 0; i < keys.length; i++) {
      db.prepare('INSERT INTO reservations VALUES (?, ?, ?, ?, ?)').run(keys[i], owner, journals[i], options.project, options.action)
    }
    db.exec('COMMIT')
  } catch (e) {
    if (e instanceof ToolNoEffectError) throw e
    const msg = e instanceof Error ? e.message : String(e)
    const code = (e as { code?: unknown })?.code
    if (String(code ?? '').includes('SQLITE') || /database is locked/.test(msg)) {
      throw new ToolNoEffectError('LayerFS admission busy; no SDK dispatch')
    }
    throw e
  } finally {
    db.close()
  }

  const appendPhase = async (phase: string, extra?: Record<string, unknown>) => {
    const line = JSON.stringify({ owner, project: options.project, action: options.action, phase, at: new Date().toISOString(), ...extra }) + '\n'
    for (const journal of journals) {
      await mkdir(dirname(journal), { recursive: true })
      const handle = await open(journal, 'a', 0o600)
      try {
        await handle.writeFile(line, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
    }
  }

  await appendPhase('admitted')

  return {
    database,
    owner,
    project: options.project,
    action: options.action,
    resources: keys,
    journals,
    appendPhase,
    release: (receipt?: unknown) => releaseReservation(database, owner, journals, receipt),
  }
}

/** Observational only. Missing journals remain inspectable because reservation
 * identity and the pre-dispatch phase were committed in the SAME SQLite txn. */
export function inspectReservation(database: string, owner: string): ReservationSnapshot {
  const db = new DatabaseSync(database, { readOnly: true })
  try { db.exec('BEGIN'); return snapshot(db, owner) } finally { db.close() }
}

function receiptJSON(receipt: unknown): string {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw Error('A verified settlement receipt is required')
  const text = JSON.stringify(receipt)
  if (Buffer.byteLength(text) > 1024 * 1024) throw Error('Oversized settlement receipt')
  return text
}

function validateJournalOwners(state: ReservationSnapshot): void {
  for (const { text } of state.evidence) {
    if (text === null) continue
    for (const line of text.split('\n').filter(Boolean)) {
      const entry = JSON.parse(line)
      if (entry.owner !== state.owner || entry.project !== state.project || entry.action !== state.action || typeof entry.phase !== 'string') throw Error('Journal ownership/evidence mismatch; no release')
    }
  }
}

function markSettled(db: DatabaseSync, state: ReservationSnapshot, receipt: string): void {
  db.prepare("UPDATE coordination_operations SET phase = 'settled', evidence = ?, receipt = ?, settled_at = ? WHERE owner = ? AND phase = 'reserved'")
    .run(JSON.stringify(state.evidence), receipt, new Date().toISOString(), state.owner)
}

function retireSettled(db: DatabaseSync, state: ReservationSnapshot): void {
  if (state.phase !== 'settled' || state.receipt === null || !state.retainedEvidence) throw Error('No durable settlement; no release')
  if (!pathsMatch(state.retainedEvidence.map(e => e.journal), state.journals)) throw Error('Retained evidence paths mismatch')
  for (const current of state.evidence) {
    const retained = state.retainedEvidence.find(e => e.journal === current.journal)!
    if (current.text !== null && current.text !== retained.text) throw Error('Journal changed after settlement; no release')
  }
  for (const { journal, text } of state.evidence) if (text !== null) unlinkSync(journal)
  db.prepare('DELETE FROM reservations WHERE owner = ?').run(state.owner)
  db.prepare("UPDATE coordination_operations SET phase = 'released', released_at = ? WHERE owner = ?").run(new Date().toISOString(), state.owner)
}

export function releaseReservation(database: string, owner: string, journals: string[], receipt: unknown = { kind: 'caller-confirmed-settled-process-receipt' }): void {
  const encodedReceipt = receiptJSON(receipt)
  const db = new DatabaseSync(database)
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    const rows = db.prepare('SELECT journal FROM reservations WHERE owner = ?').all(owner) as { journal: string }[]
    if (!pathsMatch(rows.map(row => row.journal), journals)) throw Error('Reservation owner/paths mismatch')
    const state = snapshot(db, owner)
    if (state.phase !== 'reserved') throw Error('Settlement already attempted; inspect and reconcile, never blindly retry')
    if (state.evidence.some(e => e.text === null)) throw Error('Missing admitted journal; inspect and reconcile')
    validateJournalOwners(state)
    markSettled(db, state, encodedReceipt)
    db.exec('COMMIT')
    db.exec('BEGIN IMMEDIATE')
    retireSettled(db, snapshot(db, owner))
    db.exec('COMMIT')
  } finally { db.close() }
}

export type ReconciliationDecision =
  | { ownerInactive: true; outcome: 'settled'; receipt: Record<string, unknown> }
  | { ownerInactive: true; outcome: 'not-dispatched'; receipt: Record<string, unknown> }
  | { ownerInactive: true; outcome: 'retire-settled' }

export async function reconcileReservation(database: string, owner: string, expectedFingerprint: string,
  verify: (state: Readonly<ReservationSnapshot>) => Promise<ReconciliationDecision>): Promise<ReservationSnapshot> {
  const before = inspectReservation(database, owner)
  if (before.fingerprint !== expectedFingerprint || before.phase === 'released') throw Error('Reconciliation snapshot changed or is already released')
  const decision = await verify(structuredClone(before))
  if (!decision || decision.ownerInactive !== true || !['settled', 'not-dispatched', 'retire-settled'].includes(decision.outcome)) throw Error('Authoritative inactive-owner verification required; no release')
  const db = new DatabaseSync(database)
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    const current = snapshot(db, owner)
    if (current.fingerprint !== expectedFingerprint) throw Error('Reconciliation evidence changed; inspect again')
    if (decision.outcome === 'retire-settled') {
      if (current.phase !== 'settled') throw Error('No settled receipt to reconcile')
    } else {
      if (current.phase !== 'reserved') throw Error('Settlement already recorded; cannot replace receipt')
      validateJournalOwners(current)
      if (decision.outcome === 'not-dispatched' && current.evidence.some(e => e.text?.split('\n').filter(Boolean).some(line => JSON.parse(line).phase !== 'admitted'))) throw Error('Dispatch evidence exists; cannot reconcile as not-dispatched')
      markSettled(db, current, receiptJSON({ outcome: decision.outcome, verification: JSON.parse(receiptJSON(decision.receipt)) }))
    }
    db.exec('COMMIT')
    db.exec('BEGIN IMMEDIATE')
    retireSettled(db, snapshot(db, owner))
    db.exec('COMMIT')
    return snapshot(db, owner)
  } finally { db.close() }
}
