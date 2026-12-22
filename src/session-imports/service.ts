import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { projectDataPaths } from '../utils/data-paths.ts'
import { initSource, stageSource } from './source.ts'
import type { ImportDeviceSource } from './devices.ts'

export function transaction<T>(db: DatabaseSync, write: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = write()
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
}
type Header = { sourceKey: string; workspaceYaml?: string; metadataWarning?: boolean }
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
  readonly projectId: string
  constructor(private readonly options: ImportOptions) { this.projectId = options.projectId }
  close() {
    if (this.closed) return
    this.closed = true
    this.db?.close()
  }
  private check() {
    if (this.closed || !this.options.available()) throw new ImportFailure('project_unavailable', 503)
  }
  store() {
    this.check()
    return this.db ??= openArchives(this.options.home)
  }
  hasFolder(id: string) { return !!this.options.hasFolder?.(id) }
  // Agents get references only; even the archive title may contain user text.
  references(offset: number, limit: number) {
    return this.store().prepare(`SELECT id, json_extract(meta,'$.sourceKey') AS sourceKey,
      json_extract(meta,'$.folderId') AS folderId, json_extract(meta,'$.sourceLines') AS lines,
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
  async fromDevice(nodeId: string, path: string, key: string, signal: AbortSignal, commit: Commit | undefined, authorize: Authorized) {
    signal.throwIfAborted()
    if (!await authorize()) throw new ImportFailure('unauthorized', 401)
    const hint = await metadata(await this.source(nodeId).read(nodeId, path, key, 'workspace.yaml', signal))
    if (!await authorize()) throw new ImportFailure('unauthorized', 401)
    const stream = await this.source(nodeId).read(nodeId, path, key, 'events.jsonl', signal)
    return this.ingest(stream, { sourceKey: key, ...hint }, signal, commit, () => {
      this.source(nodeId)
      return authorize()
    }, nodeId)
  }
  async ingest(stream: ReadableStream<Uint8Array>, header: Header | undefined, signal: AbortSignal,
    commit: Commit | undefined, authorize: Authorized, sourceNodeId?: string) {
    this.check()
    const projectId = this.projectId
    let staged: Awaited<ReturnType<typeof stageSource>>
    try { staged = await stageSource(this.options.home, projectId, stream, { ...header, signal }) }
    catch (error) {
      if (error instanceof Error && error.message === 'unsupported_format') throw new ImportFailure('unsupported_format', 422)
      if (error instanceof Error && error.message === 'too_large') throw new ImportFailure('too_large', 413)
      throw error
    }
    try {
      const { id, info, projection: { events, ...projection } } = staged
      if (!info.sourceBytes || (!header && info.rawOnly && !events.length)) throw new ImportFailure('unsupported_format', 422)
      const folderId = commit?.folderId
      const meta = { ...projection, ...info, ...(header?.metadataWarning ? { metadataWarning: true } : {}),
        id, folderId, sourceNodeId, count: events.length, importedAt: new Date().toISOString(), source: 'github-copilot-jsonl-v2' }
      if (!await authorize()) throw new ImportFailure('unauthorized', 401)
      signal.throwIfAborted()
      this.check()
      if (!commit) return { ...meta, duplicate: false }
      if (commit.previewId !== id) throw new ImportFailure('preview_changed', 409)
      if (folderId !== undefined && (!folderId || !this.options.hasFolder?.(folderId))) throw new ImportFailure('workspace_unavailable', 409)
      const database = this.store()
      return transaction(database, () => {
        const row = database.prepare('SELECT meta FROM copilot_v1 WHERE project=? AND id=?').get(projectId, id)
        const prior = row && JSON.parse(String(row.meta)) as typeof meta | undefined
        if (prior?.rawHash) return { ...prior, duplicate: true }
        const entry = prior ? { ...meta, importedAt: prior.importedAt, folderId: prior.folderId ?? folderId } : meta
        database.prepare('INSERT INTO copilot_v1 VALUES (?, ?, ?, ?) ON CONFLICT(project,id) DO UPDATE SET meta=excluded.meta, events=excluded.events')
          .run(projectId, id, JSON.stringify(entry), JSON.stringify(events))
        staged.persist(database)
        return { ...entry, duplicate: !!prior }
      })
    } finally { staged.dispose() }
  }
}
