import { parseWorkspaceLineage, type WorkspaceLineage } from './lineage.ts'
import { CHAT_TOKEN_PATTERN } from '../shared/chat-id.ts'
import { projectStoragePath } from '../utils/data-paths.ts'
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, normalize, parse } from 'node:path'
import { localFolderWorkdirRef, type WorkdirState, type WorkdirRefV2 } from '../sessions/locality.ts'
import { FolderError, type FolderRecord, type LayerFSFolderRecord, type RemoteFolderRecord } from './contracts.ts'
import type { ProjectCatalog } from '../projects/catalog.ts'
import { isManagedWorkdir, ownsManagedWorkdir } from '../execution/managed-workdir.ts'

// A rename must not mint new resource identities for existing directory grants.
const FOLDER_PREFIX = 'local-project-v1:'
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function isChatRequestId(value: unknown): value is string {
  return typeof value === 'string' && (CHAT_TOKEN_PATTERN.test(value) || UUID_PATTERN.test(value))
}

export { FolderError } from './contracts.ts'

export function absoluteDirectoryPath(value: unknown): string {
  if (
    typeof value !== 'string' || !value || value.length > 10_000 ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    !isAbsolute(value) ||
    (process.platform === 'win32' && parse(normalize(value)).root === '\\')
  ) {
    throw new FolderError('invalid_path', 'Choose an absolute folder path.')
  }
  return normalize(value)
}

/** Optional registration metadata; existing folders are never backfilled. */
export function folderDescription(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new FolderError('invalid_description', 'Folder description must be a string.')
  return value
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

export async function existingDirectory(value: unknown): Promise<string> {
  const path = absoluteDirectoryPath(value)
  try {
    const canonical = await realpath(path)
    if (!(await stat(canonical)).isDirectory()) throw new Error('not directory')
    return canonical
  } catch {
    throw new FolderError(
      'folder_unavailable',
      'The folder is unavailable. Restore it or open an existing folder.',
      409,
    )
  }
}

function parseRecords(value: unknown): FolderRecord[] {
  const invalid = () => new FolderError(
    'invalid_registry',
    'The saved folder registry is invalid. Restore the registry before continuing.',
    500,
  )
  if (
    !value || typeof value !== 'object' ||
    !('version' in value) || value.version !== 2 || Object.keys(value).some(key => !['version', 'folders'].includes(key)) ||
    !('folders' in value) || !Array.isArray(value.folders)
  ) throw invalid()
  const ids = new Set<string>()
  const paths = new Set<string>()
  return value.folders.map((record: unknown) => {
    if (!record || typeof record !== 'object') throw invalid()
    const item = record as Record<string, unknown>
    if (
      typeof item.id !== 'string' || !UUID_PATTERN.test(item.id) ||
      typeof item.name !== 'string' || !item.name.trim() ||
      (item.description !== undefined && typeof item.description !== 'string') ||
      typeof item.createdAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(item.createdAt) ||
      !Number.isFinite(Date.parse(item.createdAt)) ||
      new Date(item.createdAt).toISOString() !== item.createdAt
    ) throw invalid()
    if (item.kind !== undefined && item.kind !== 'local') throw invalid()
    if (item.workdir !== undefined || item.mount !== undefined || item.identity !== undefined) throw invalid()
    let path: string
    try {
      path = absoluteDirectoryPath(item.path)
    } catch {
      throw invalid()
    }
    if (ids.has(item.id.toLowerCase()) || paths.has(pathKey(path))) throw invalid()
    ids.add(item.id.toLowerCase())
    paths.add(pathKey(path))
    return { ...(item.lineage !== undefined ? { lineage: parseWorkspaceLineage(item.lineage) } : {}), id: item.id, name: item.name, path, createdAt: item.createdAt,
      ...(item.description !== undefined ? { description: item.description as string } : {}) }
  })
}

/** Injected by the owning Project service, never supplied by tool arguments.
 * authorize must verify the live Project namespace, not merely decode mount metadata.
 * Availability is asynchronous; synchronous lookup only declares registry membership.
 */
export interface LayerFSFolderService {
  lookup?: (folder: LayerFSFolderRecord) => WorkdirState
  authorize: (mount: string, signal: AbortSignal) => Promise<{ path: string; name?: string }>
  ensureSelected?: (folder: LayerFSFolderRecord, signal: AbortSignal) => Promise<void>
  requireAvailable: (folder: LayerFSFolderRecord, signal: AbortSignal) => Promise<void>
}

/** Host-injected ownership checks. Selection and execution have different readiness barriers. */
export interface RemoteFolderService {
  register(ref: WorkdirRefV2, signal: AbortSignal, description?: string): Promise<RemoteFolderRecord>
  requireExecutionAvailable(folder: RemoteFolderRecord, signal: AbortSignal): Promise<RemoteFolderRecord>
  requireAvailable(folder: RemoteFolderRecord, signal: AbortSignal): Promise<RemoteFolderRecord>
}

export class FolderRegistry {
  readonly filePath: string
  #records: FolderRecord[] = []
  #initialization?: Promise<void>
  #ready = false
  #writes: Promise<unknown> = Promise.resolve()
  #remoteOwnership?: RemoteFolderService
  #layerfs?: LayerFSFolderService

  configureLayerFS(service: LayerFSFolderService): void { this.#layerfs = service }

  async registerLayerFS(mount: string, signal: AbortSignal, description?: string): Promise<LayerFSFolderRecord> {
    this.#assertReady()
    if (!this.scope || !this.#layerfs) throw new FolderError('layerfs_unavailable', 'Project LayerFS authorization is not configured.', 503)
    signal.throwIfAborted()
    const metadata = await this.#layerfs.authorize(mount, signal)
    signal.throwIfAborted()
    return this.scope.catalog.registerLayerFSFolder(this.scope.projectId, mount, metadata, signal, description)
  }

  constructor(workspace: string, private readonly scope?: { projectId: string; catalog: ProjectCatalog }) {
    this.filePath = projectStoragePath(absoluteDirectoryPath(workspace), 'folders.v2.json')
  }

  init(): Promise<void> {
    return this.#initialization ??= this.#load()
  }

  async #load(): Promise<void> {
    let content: string
    try {
      content = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.#ready = true
      return
    }
    let data: unknown
    try {
      data = JSON.parse(content)
    } catch {
      throw new FolderError('invalid_registry', 'The saved folder registry is invalid.', 500)
    }
    this.#records = parseRecords(data)
    this.#ready = true
  }

  #assertReady(): void {
    if (!this.#ready) throw new Error('FolderRegistry.init() must complete first')
  }

  list(): FolderRecord[] {
    this.#assertReady()
    if (this.scope) return this.scope.catalog.folders(this.scope.projectId)
    return this.#records.map((record) => ({ ...record }))
  }

  archived(): FolderRecord[] {
    this.#assertReady()
    return this.scope ? this.scope.catalog.archivedFolders(this.scope.projectId) : []
  }

  async recordLineage(id: string, value: WorkspaceLineage): Promise<void> {
    this.#assertReady()
    if (this.scope) return this.scope.catalog.recordLineage(this.scope.projectId, id, value)
    const lineage = parseWorkspaceLineage(value)
    const folder = this.get(id)
    if (!folder || id === lineage.parentId || !this.get(lineage.parentId)) throw new Error('Invalid Workspace parent')
    if (folder.lineage && JSON.stringify(folder.lineage) !== JSON.stringify(lineage)) throw new Error('Workspace lineage cannot change')
    for (let parent = this.get(lineage.parentId), seen = new Set<string>(); parent; parent = parent.lineage ? this.get(parent.lineage.parentId) : undefined) {
      if (parent.id === id || seen.has(parent.id)) throw new Error('Workspace lineage cycle')
      seen.add(parent.id)
    }
    const next = this.#records.map(item => item.id === id ? { ...item, lineage } : item)
    await this.#persist(next)
    this.#records = next
  }

  get(id: string): FolderRecord | undefined {
    this.#assertReady()
    if (this.scope) return this.list().find(record => record.id === id)
    const record = this.#records.find((record) => record.id === id)
    return record ? { ...record } : undefined
  }

  async register(path: string, signal?: AbortSignal, description?: string): Promise<FolderRecord> {
    this.#assertReady()
    description = folderDescription(description)
    if (this.scope) return this.scope.catalog.registerFolder(this.scope.projectId, path, signal, description)
    const pending = this.#writes.then(async () => {
      signal?.throwIfAborted()
      const canonical = await existingDirectory(path)
      signal?.throwIfAborted()
      const existing = this.#records.find((record) => pathKey(record.path) === pathKey(canonical))
      if (existing) return { ...existing }
      const folder: FolderRecord = {
        id: randomUUID(),
        name: basename(canonical) || canonical,
        path: canonical,
        ...(description !== undefined ? { description } : {}),
        createdAt: new Date().toISOString(),
      }

      const next = [...this.#records, folder]
      await this.#persist(next, signal)
      this.#records = next
      return { ...folder }
    })
    this.#writes = pending.catch(() => {})
    return pending
  }

  reserveDestination(path: string): Promise<() => void> {
    return this.scope ? this.scope.catalog.reserveDestination(this.scope.projectId, path) : Promise.resolve(() => {})
  }

  configureRemote(ownership: RemoteFolderService): void {
    this.#remoteOwnership = ownership
  }

  acquireAccess(): () => void {
    return this.scope?.catalog.acquireFolderAccess(this.scope.projectId) ?? (() => {})
  }

  async changeProject(id: string, targetProjectId?: string, signal = new AbortController().signal): Promise<FolderRecord | undefined> {
    this.#assertReady()
    if (!this.scope) throw new FolderError('projects_unavailable', 'Project folder ownership is not configured.', 503)
    if (this.scope) this.scope.catalog.assertFolderAdmission(this.scope.projectId)
    const folder = this.get(id)
    if (!folder) throw new FolderError('folder_not_found', 'Folder not found.', 404)
    if (folder.kind === 'layerfs' && targetProjectId !== undefined) throw new FolderError('layerfs_project_bound', 'LayerFS mounts cannot move between Projects.', 409)
    if (folder.kind === 'remote' || folder.kind === 'layerfs' || targetProjectId !== undefined) await this.requireAvailable(id, signal)
    return this.scope.catalog.changeFolderProject(this.scope.projectId, id, targetProjectId, signal)
  }

  assertSessionFolder(state: { sessionId?: string; folderId?: string; workdir?: WorkdirRefV2 }): void {
    if (this.scope) this.scope.catalog.assertFolderAdmission(this.scope.projectId)
    if (state.folderId) {
      const folder = this.get(state.folderId)
      if (!folder) throw new FolderError('folder_access_revoked', 'This conversation’s folder was removed or moved. Its history is preserved.', 409)
      const bound = folder.kind === 'remote' || folder.kind === 'layerfs' ? folder.workdir : localFolderWorkdirRef(folder.id)
      if (!state.workdir || bound.nodeId !== state.workdir.nodeId || bound.workdirId !== state.workdir.workdirId) {
        throw new FolderError('folder_workdir_mismatch', 'This conversation’s workdir does not match its registered folder. No alternate target was selected.', 409)
      }
    }
    if (!this.scope) return
    if (state.workdir && isManagedWorkdir(state.workdir.workdirId) &&
      (state.folderId || state.workdir.nodeId === 'local' || !ownsManagedWorkdir(this.scope.projectId, state.workdir.workdirId))) {
      throw new FolderError('folder_access_revoked', 'This managed session workdir does not belong to this project.', 409)
    }
    if (state.sessionId && this.scope.catalog.isRetiredSession(this.scope.projectId, state.sessionId) ||
      (state.folderId ? !this.get(state.folderId) : state.workdir &&
        this.scope.catalog.isRetiredWorkdir(this.scope.projectId, state.workdir))) {
      throw new FolderError('folder_access_revoked', 'This conversation’s folder was removed or moved to another project. Its history is preserved; open a new conversation from the current folder owner.', 409)
    }
  }

  isRetiredWorkdir(ref: WorkdirRefV2): boolean {
    return this.scope?.catalog.isRetiredWorkdir(this.scope.projectId, ref) ?? false
  }

  registerRemote(ref: WorkdirRefV2, signal: AbortSignal, description?: string): Promise<RemoteFolderRecord> {
    this.#assertReady()
    if (isManagedWorkdir(ref.workdirId)) throw new FolderError('managed_workdir_not_folder', 'Managed session workdirs cannot be registered as project folders.')
    if (!this.#remoteOwnership) throw new FolderError('remote_folders_unavailable', 'Remote folder ownership is not configured.', 503)
    return this.#remoteOwnership.register(ref, signal, folderDescription(description))
  }

  ownsRemoteWorkdir(ref: WorkdirRefV2): boolean {
    return this.list().some(folder => folder.kind === 'remote' && folder.workdir.nodeId === ref.nodeId &&
      folder.workdir.workdirId === ref.workdirId)
  }

  async #persist(records: FolderRecord[], signal?: AbortSignal): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const temporary = `${this.filePath}.${randomUUID()}.tmp`
    let created = false
    try {
      signal?.throwIfAborted()
      const file = await open(temporary, 'wx', 0o600)
      created = true
      try {
        await file.writeFile(`${JSON.stringify({ version: 2, folders: records }, null, 2)}\n`, {
          encoding: 'utf8',
          signal,
        })
        await file.sync()
      } finally {
        await file.close()
      }
      signal?.throwIfAborted()
      // Rename is the commit point; a later abort must not report an uncommitted record.
      await rename(temporary, this.filePath)
      created = false
    } finally {
      if (created) await unlink(temporary)
    }
  }

  /** Existing-target admission; ownership registration/transfer keeps its full refresh. */
  async requireExecutionAvailable(id: string, signal: AbortSignal = new AbortController().signal): Promise<FolderRecord> {
    if (this.scope) this.scope.catalog.assertFolderAdmission(this.scope.projectId)
    const folder = this.get(id)
    if (!folder) throw new FolderError('folder_not_found', 'Folder not found.', 404)
    if (folder.kind === 'layerfs') {
      signal.throwIfAborted()
      const state = this.#layerfs?.lookup?.(folder)
      if (state?.node !== 'online' || !state.workdir?.online) throw new FolderError('layerfs_unavailable', 'LayerFS execution target unavailable; no fallback.', 503)
      // Resolve identity only: the validated filesystem operation owns lazy
      // readiness. Status here would reject a legitimately stopped runtime.
      return folder
    }
    if (folder.kind !== 'remote') return this.requireAvailable(id, signal)
    if (!this.#remoteOwnership) throw new FolderError('remote_folders_unavailable', 'Remote folder ownership is not configured.', 503)
    return this.#remoteOwnership.requireExecutionAvailable(folder, signal)
  }

  /** Selection-only readiness. Observation and historical access remain nonactivating. */
  async requireSelectionAvailable(id: string, signal: AbortSignal = new AbortController().signal): Promise<FolderRecord> {
    signal.throwIfAborted()
    if (this.scope) this.scope.catalog.assertFolderAdmission(this.scope.projectId)
    const folder = this.get(id)
    if (!folder) throw new FolderError('folder_not_found', 'Folder not found.', 404)
    if (folder.kind === 'layerfs') {
      if (!this.#layerfs?.ensureSelected) throw new FolderError('layerfs_unavailable', 'Workspace readiness is not configured; selection unchanged.', 503)
      await this.#layerfs.ensureSelected(folder, signal)
    }
    signal.throwIfAborted()
    if (JSON.stringify(this.get(id)) !== JSON.stringify(folder)) throw new FolderError('folder_unavailable', 'Workspace changed during readiness; selection unchanged.', 409)
    return this.requireAvailable(id, signal)
  }

  async requireAvailable(id: string, signal: AbortSignal = new AbortController().signal): Promise<FolderRecord> {
    if (this.scope) this.scope.catalog.assertFolderAdmission(this.scope.projectId)
    const folder = this.get(id)
    if (!folder) throw new FolderError('folder_not_found', 'Folder not found.', 404)
    if (folder.kind === 'remote') {
      if (!this.#remoteOwnership) throw new FolderError('remote_folders_unavailable', 'Remote folder ownership is not configured.', 503)
      return this.#remoteOwnership.requireAvailable(folder, signal)
    }
    if (folder.kind === 'layerfs') {
      if (!this.#layerfs) throw new FolderError('layerfs_unavailable', 'Project LayerFS authorization is not configured.', 503)
      await this.#layerfs.requireAvailable(folder, signal)
      return folder
    }
    const canonical = await existingDirectory(folder.path)
    if (pathKey(canonical) !== pathKey(folder.path)) {
      throw new FolderError('folder_unavailable', 'The registered folder changed. Open the folder again.', 409)
    }
    return folder
  }

  lookupWorkdir(ref: WorkdirRefV2): WorkdirState | undefined {
    if (ref.nodeId === 'layerfs') {
      const folder = this.list().find((folder): folder is LayerFSFolderRecord => folder.kind === 'layerfs' && folder.mount === ref.workdirId)
      if (folder && this.#layerfs?.lookup) return this.#layerfs.lookup(folder)
      return { node: 'online', ...(folder && this.#layerfs ? { workdir: { online: true, backend: 'layerfs' as const, workspace: ref.workdirId } } : {}) }
    }
    if (ref.version !== 2 || ref.nodeId !== 'local' || !ref.workdirId.startsWith(FOLDER_PREFIX)) {
      return undefined
    }
    const folder = this.get(ref.workdirId.slice(FOLDER_PREFIX.length))
    if (!folder || folder.kind === 'remote' || folder.kind === 'layerfs') return { node: 'online' }
    let online = false
    try {
      online = statSync(folder.path).isDirectory() &&
        pathKey(realpathSync(folder.path)) === pathKey(folder.path)
    } catch {
      // Missing or inaccessible folders remain registered, but are never recreated.
    }
    const workdir = { online, ...(online ? { path: folder.path } : {}) }
    return { node: 'online', workdir }
  }
}
