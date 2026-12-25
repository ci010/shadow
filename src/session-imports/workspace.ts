import { isExecutionIdentifier } from '../execution/workdir-contracts.ts'
import type { FolderRecord } from '../folders/contracts.ts'
import { existingDirectory, type FolderRegistry } from '../folders/registry.ts'
import { pickFolder, type FolderPickerOptions } from '../folders/picker-service.ts'
import { localFolderWorkdirRef, type WorkdirRefV2 } from '../sessions/locality.ts'

type Options = {
  folders: Pick<FolderRegistry, 'list' | 'requireSelectionAvailable'>
  mainNodeId: () => string
  register: (nodeId: string, path: string, signal: AbortSignal) => Promise<FolderRecord>
}
type Source = {
  sourceFolder?: string
  /** Supplied by the device reader only, never by uploaded metadata. */
  sourceNodeId?: string
  metadataWarning?: boolean
  folderConflict?: boolean
  folderId?: string
}
type Selection = { folderId?: string; workdir?: WorkdirRefV2; workspaceWarning?: boolean }

// Lexical comparison only. The owning device's picker must check existence and
// canonicalize. Do not resolve a Child path against Main's filesystem or cwd.
function pathKey(path: string) {
  if (typeof path !== 'string' || !path || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) return
  const windows = /^[A-Za-z]:[\\/]/.test(path)
  if (!windows && (!path.startsWith('/') || path.includes('\\'))) return
  const key = (windows ? path.replaceAll('\\', '/').toLowerCase() : path).replace(/\/$/, '')
  const parts = key.slice(windows ? 3 : 1).split('/')
  if (parts.some(part => !part.trim() || part === '.' || part === '..')) return
  if (windows && parts.some(part => /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) return
  return key
}

/** Use the ordinary owner picker and Project ownership checks. Reject path
 * redirection (including symlinks to a volume root) before adding a grant. */
export function importWorkspaces(folders: FolderRegistry, picker: FolderPickerOptions, mainNodeId: () => string): Options {
  return { folders, mainNodeId, async register(nodeId, path, signal) {
    const key = pathKey(path)
    const { folder } = await pickFolder({ picker, registry: {
      async register(local, signal) {
        const canonical = await existingDirectory(local)
        if (!key || nodeId !== mainNodeId() || pathKey(canonical) !== key) throw new Error('Source directory mismatch')
        return folders.register(canonical, signal)
      },
      registerRemote(ref, signal) {
        if (!key || nodeId !== ref.nodeId || pathKey(ref.displayPathSnapshot ?? '') !== key) throw new Error('Source directory mismatch')
        return folders.registerRemote(ref, signal)
      },
    } }, 'select', { nodeId, path }, signal)
    return folder
  } }
}

function selection(folder: FolderRecord): Selection {
  return {
    folderId: folder.id,
    workdir: folder.kind === 'remote' || folder.kind === 'layerfs' ? folder.workdir : localFolderWorkdirRef(folder.id),
  }
}

export async function resolveImportWorkspace(options: Options, source: Source, signal: AbortSignal): Promise<Selection> {
  signal.throwIfAborted()
  const { folders } = options
  const { folderId, sourceFolder, sourceNodeId } = source
  if (folderId !== undefined) {
    const folder = await folders.requireSelectionAvailable(folderId, signal)
    signal.throwIfAborted()
    return selection(folder)
  }

  const warning = { workspaceWarning: true }
  if (source.metadataWarning || source.folderConflict || !sourceFolder) return warning
  const key = pathKey(sourceFolder)
  if (!key || (sourceNodeId !== undefined && !isExecutionIdentifier(sourceNodeId))) return warning
  try {
    const node = (folder: FolderRecord) => folder.kind === 'remote' ? folder.workdir.nodeId : options.mainNodeId()
    const matches = (folder: FolderRecord) => folder.kind !== 'layerfs' && (sourceNodeId === undefined
      ? folder.path === sourceFolder
      : node(folder) === sourceNodeId && pathKey(folder.path) === key)
    const candidates = folders.list().filter(matches)
    if (candidates.length > 1) return warning
    if (candidates.length === 1) {
      const folder = await folders.requireSelectionAvailable(candidates[0].id, signal)
      signal.throwIfAborted()
      return matches(folder) ? selection(folder) : warning
    }
    if (!sourceNodeId) return warning
    const folder = await options.register(sourceNodeId, sourceFolder, signal)
    signal.throwIfAborted()
    return folder.kind !== 'layerfs' && node(folder) === sourceNodeId && pathKey(folder.path) ? selection(folder) : warning
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && error.name === 'AbortError') throw error
    return warning
  }
}
