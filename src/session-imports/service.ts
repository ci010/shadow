import { newChatSessionId } from '../sessions/new-chat.ts'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { projectDataPaths } from '../utils/data-paths.ts'
import { buildTimeline, deleteTimeline, initTimeline, readTimeline } from './timeline.ts'
import { deleteSource, initSource, stageSource } from './source.ts'
import type { ImportDeviceSource } from './devices.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { copilotHandoff } from './chat.ts'
import { resolveImportWorkspace } from './workspace.ts'

export async function transaction<T>(db: DatabaseSync, write: () => T | Promise<T>) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = await write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** A separate Project store: no SessionManager, provider, tool or recovery records. */
function openArchives(home: string) {
  const dir = projectDataPaths(home).state
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session-imports.sqlite')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!lstatSync(dir).isDirectory() || (stat && !stat.isFile())) throw new Error('Invalid import storage')
  const db = new DatabaseSync(file, { allowExtension: false })
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS copilot_v1 (
      project TEXT NOT NULL, id TEXT NOT NULL, meta TEXT NOT NULL, events TEXT NOT NULL,
      PRIMARY KEY(project, id))`)
    initSource(db)
    initTimeline(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export const defaultCopilotPath = '~/.copilot/session-state'
export interface ImportDevice { nodeId: string; name: string; role: 'main' | 'child'; available: boolean }
export interface ImportOptions {
  home: string
  projectId: string
  available: () => boolean
  hasFolder?: (id: string) => boolean
  devices?: () => ImportDevice[]
  source?: ImportDeviceSource
  chat?: {
    sessions: Pick<SessionManager, 'getSessionState' | 'buildSession' | 'bindInitialHandoffWorkspace'>
    workspace: Parameters<typeof resolveImportWorkspace>[0]
  }
}
interface ChatLink { sessionId?: string; pendingSessionId?: string; workspaceWarning?: boolean }
type Header = { partial?: boolean; sourceKey: string; workspaceYaml?: string; metadataWarning?: boolean }
type Commit = { previewId: string; folderId?: string }
type Authorized = () => boolean | Promise<boolean>
export class ImportFailure extends Error {
  constructor(code: string, readonly status: 401 | 409 | 413 | 422 | 503) { super(code) }
}

async function metadata(stream: ReadableStream<Uint8Array>): Promise<Pick<Header, 'workspaceYaml' | 'metadataWarning'>> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 256 * 1024) {
        await reader.cancel()
        return { metadataWarning: true }
      }
      chunks.push(value)
    }
    if (!size) return {}
    try { return { workspaceYaml: new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)) } }
    catch { return { metadataWarning: true } }
  } finally { reader.releaseLock() }
}

/** Bound once by the Project runtime. Neither HTTP nor the tool supplies a target Project. */
export class SessionImportService {
  private db?: DatabaseSync
  private closed = false
  private readonly lifetime = new AbortController()
  private writing = false
  private active = 0
  private readonly drained = Promise.withResolvers<void>()
  readonly projectId: string
  constructor(private readonly options: ImportOptions) { this.projectId = options.projectId }
  async close() {
    this.closed = true
    this.lifetime.abort()
    // A query may be yielding with an open iterator, or a transaction may
    // still need to roll back. Both must unwind before releasing the home.
    if (this.active) await this.drained.promise
    if (this.db?.isOpen) this.db.close()
  }
  private check() {
    if (this.closed || !this.options.available()) throw new ImportFailure('project_unavailable', 503)
  }
  store() {
    this.check()
    if (this.writing) throw new ImportFailure('archive_busy', 409)
    return this.db ??= openArchives(this.options.home)
  }
  hasFolder(id: string) { return !!this.options.hasFolder?.(id) }
  // Agents get references only; even the archive title may contain user text.
  references(offset: number, limit: number) {
    return this.store().prepare(`SELECT id, json_extract(meta,'$.sourceKey') AS sourceKey, json_extract(meta,'$.sessionId') AS sessionId,
      json_extract(meta,'$.partial') AS partial, json_extract(meta,'$.folderId') AS folderId, json_extract(meta,'$.sourceLines') AS lines,
      json_extract(meta,'$.importedAt') AS importedAt FROM copilot_v1 WHERE project=? ORDER BY rowid DESC LIMIT ? OFFSET ?`)
      .all(this.projectId, limit, offset)
  }
  devices() {
    this.check()
    return this.options.devices?.() ?? []
  }
  private source(nodeId: string) {
    if (!this.devices().some(d => d.nodeId === nodeId && d.available) || !this.options.source) {
      throw new ImportFailure('device_unavailable', 503)
    }
    return this.options.source
  }
  scan(nodeId: string, path: string, signal: AbortSignal) {
    return this.source(nodeId).scan(nodeId, path, signal)
  }
  async fromDevice(nodeId: string, path: string, key: string, signal: AbortSignal, commit: Commit | undefined, authorize: Authorized,
    { partial = false, workspace = false }: { partial?: boolean; workspace?: boolean } = {}) {
    signal.throwIfAborted()
    if (!await authorize()) throw new ImportFailure('unauthorized', 401)
    // Index-only sessions need not have a directory at all. If the scan did
    // find YAML, verify it together with the reconstructed turns.
    const hint = partial && !workspace ? {} : await metadata(await this.source(nodeId).read(nodeId, path, key, 'workspace.yaml', signal))
    if (!await authorize()) throw new ImportFailure('unauthorized', 401)
    const stream = await this.source(nodeId).read(nodeId, path, key, partial ? 'index.turns' : 'events.jsonl', signal)
    return this.ingest(stream, { sourceKey: key, partial, ...hint }, signal, commit, () => {
      this.source(nodeId)
      return authorize()
    }, nodeId)
  }
  // Yield between chunks without exposing uncommitted data to another request.
  // Only this Project's archive connection is reserved, not the Main event loop.
  private async access<T>(mode: 'read' | 'write', operation: (database: DatabaseSync) => Promise<T>) {
    const db = this.store()
    if (mode === 'write') this.writing = true
    this.active++
    try { return await operation(db) }
    finally {
      if (mode === 'write') this.writing = false
      if (--this.active === 0 && this.closed) this.drained.resolve()
    }
  }
  timeline(id: string, page: number, query: string, signal: AbortSignal) {
    return this.access('read', db => readTimeline(db, this.projectId, id, page, query, AbortSignal.any([signal, this.lifetime.signal])))
  }
  delete(id: string) {
    return this.access('write', db => transaction(db, () => {
      deleteTimeline(db, this.projectId, id)
      deleteSource(db, this.projectId, id)
      return db.prepare('DELETE FROM copilot_v1 WHERE project=? AND id=?').run(this.projectId, id)
    }))
  }
  private async index<T extends { id: string; title: string }>(db: DatabaseSync, meta: T, signal: AbortSignal) {
    const stats = await buildTimeline(db, this.projectId, meta.id, signal)
    return { ...meta, ...stats, title: stats.title || meta.title, rawOnly: !stats.count, paged: true }
  }
  async open(id: string, signal: AbortSignal) {
    const database = this.store()
    const row = database.prepare('SELECT meta, events FROM copilot_v1 WHERE project=? AND id=?').get(this.projectId, id)
    if (!row) return undefined
    const meta = JSON.parse(String(row.meta))
    // Upgrade old full-source archives lazily; never rewrite a projection-only v1 archive.
    if (meta.paged === undefined && meta.rawHash && (meta.rawOnly || meta.count > 20)) {
      return this.access('write', database => transaction(database, async () => {
        const upgraded = await this.index(database, meta, AbortSignal.any([signal, this.lifetime.signal]))
        this.check()
        database.prepare("UPDATE copilot_v1 SET meta=?, events='[]' WHERE project=? AND id=?").run(JSON.stringify(upgraded), this.projectId, id)
        return { ...upgraded, events: [] }
      }))
    }
    return { ...meta, events: JSON.parse(String(row.events)) }
  }
  async ingest(stream: ReadableStream<Uint8Array>, header: Header | undefined, signal: AbortSignal,
    commit: Commit | undefined, authorize: Authorized, sourceNodeId?: string) {
    this.check()
    const projectId = this.projectId
    signal = AbortSignal.any([signal, this.lifetime.signal])
    let staged: Awaited<ReturnType<typeof stageSource>>
    try { staged = await stageSource(this.options.home, projectId, stream, { ...header, signal }) }
    catch (error) {
      if (error instanceof Error && error.message === 'unsupported_format') throw new ImportFailure('unsupported_format', 422)
      if (error instanceof Error && error.message === 'too_large') throw new ImportFailure('too_large', 413)
      throw error
    }
    try {
      const { id, info: { indexTurns, ...info }, projection: { events, ...projection } } = staged
      if (!info.sourceBytes || (!header && info.rawOnly && !events.length)) throw new ImportFailure('unsupported_format', 422)
      if (header?.partial && (!indexTurns || info.sourceSessionId !== header.sourceKey)) throw new ImportFailure('unsupported_format', 422)
      const folderId = commit?.folderId
      const meta = { ...projection, ...info, ...(header?.metadataWarning ? { metadataWarning: true } : {}),
        id, folderId, sourceNodeId, count: events.length, importedAt: new Date().toISOString(), paged: false,
        ...(header?.partial ? { partial: true, turns: indexTurns } : {}),
        source: header?.partial ? 'github-copilot-index-v1' : 'github-copilot-jsonl-v2' }
      if (!await authorize()) throw new ImportFailure('unauthorized', 401)
      signal.throwIfAborted()
      this.check()
      if (!commit) return { ...meta, duplicate: false }
      if (commit.previewId !== id) throw new ImportFailure('preview_changed', 409)
      if (folderId !== undefined && (!folderId || !this.options.hasFolder?.(folderId))) throw new ImportFailure('workspace_unavailable', 409)
      const assertCurrent = async () => {
        if (!await authorize()) throw new ImportFailure('unauthorized', 401)
        signal.throwIfAborted()
        this.check()
        if (folderId && !this.hasFolder(folderId)) throw new ImportFailure('workspace_unavailable', 409)
      }
      return await this.access('write', async database => {
        const row = database.prepare('SELECT meta FROM copilot_v1 WHERE project=? AND id=?').get(projectId, id)
        const prior = row && JSON.parse(String(row.meta)) as (typeof meta & ChatLink) | undefined
        const entry: typeof meta & ChatLink = prior?.rawHash ? prior : await transaction(database, async () => {
          const base = prior ? { ...meta, importedAt: prior.importedAt, folderId: prior.folderId ?? folderId } : meta
          await staged.persist(database)
          const entry = info.rawOnly || events.length > 20 || projection.truncated ? await this.index(database, base, signal) : base
          await assertCurrent()
          database.prepare('INSERT INTO copilot_v1 VALUES (?, ?, ?, ?) ON CONFLICT(project,id) DO UPDATE SET meta=excluded.meta, events=excluded.events')
            .run(projectId, id, JSON.stringify(entry), entry.paged ? '[]' : JSON.stringify(events))
          return entry
        })
        const target = this.options.chat
        if (!target) return { ...entry, duplicate: !!prior }

        // Serialize publication with the archive writer, but never hold a SQL
        // transaction across device RPCs or the separate native session store.
        const update = database.prepare('UPDATE copilot_v1 SET meta=? WHERE project=? AND id=?')
        const link = (sessionId: string, folderId: string | undefined, duplicate: boolean) => {
          const linked = { ...entry, pendingSessionId: undefined, sessionId, folderId, workspaceWarning: !folderId || undefined }
          update.run(JSON.stringify(linked), projectId, id)
          return { ...linked, duplicate }
        }
        // Use only the current verified device read for registration. In
        // particular, a client upload must not inherit an old device identity.
        const selectWorkspace = async () => {
          await assertCurrent()
          const workspace = await resolveImportWorkspace(target.workspace, meta, signal).catch(() => {
            signal.throwIfAborted()
            throw new ImportFailure('workspace_unavailable', 409)
          })
          await assertCurrent()
          return workspace
        }
        const existing = entry.pendingSessionId ?? entry.sessionId
        if (existing) {
          const state = target.sessions.getSessionState(existing)
          if (state && !state.retirement) {
            if (!state.folderId && sourceNodeId && (!entry.sourceNodeId || entry.sourceNodeId === sourceNodeId)) {
              await target.sessions.bindInitialHandoffWorkspace(existing, selectWorkspace)
            }
            return link(existing, state.folderId, true)
          }
        }
        const handoff = await copilotHandoff(database, projectId, { ...meta, title: entry.title }, signal, assertCurrent)
        if (!handoff) throw new ImportFailure('unsupported_format', 422)
        try {
          const workspace = await selectWorkspace()
          // Reserve before publishing. A restart between the two stores can
          // recover the chat by ID, without replacing any continued history.
          const sessionId = newChatSessionId(id => target.sessions.getSessionState(id))
          entry.workspaceWarning = workspace.workspaceWarning
          entry.sourceNodeId = sourceNodeId
          update.run(JSON.stringify({ ...entry, pendingSessionId: sessionId }), projectId, id)
          await target.sessions.buildSession(sessionId, undefined, {
            mode: 'session', topic: handoff.topic, folderId: workspace.folderId, workdir: workspace.workdir,
            initialHandoff: handoff.seed,
          })
          return link(sessionId, workspace.folderId, false)
        } finally { await handoff.dispose() }
      })
    } finally { staged.dispose() }
  }
}
