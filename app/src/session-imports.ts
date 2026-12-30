import { apiUrl } from './api-url.ts'

export interface Meta {
  id: string
  title: string
  importedAt: string
  count: number
  skipped: number
  incomplete: number
  truncated: number
  sourceKey?: string
  sourceSessionId?: string
  sourceFolder?: string
  sourceLines?: number
  sourceBytes?: number
  rawHash?: string
  partial?: boolean
  turns?: number
  paged?: boolean
  rawOnly?: boolean
  folderConflict?: boolean
  metadataWarning?: boolean
  folderId?: string
}
export interface DirectorySource { sourceKey: string; workspace?: File }

async function sourceBody(file: File, source?: DirectorySource) {
  if (!source) return file
  let workspaceYaml: string | undefined
  let metadataWarning = false
  if (source.workspace) {
    if (source.workspace.size > 256 * 1024) metadataWarning = true
    else {
      try { workspaceYaml = new TextDecoder('utf-8', { fatal: true }).decode(await source.workspace.arrayBuffer()) }
      catch { metadataWarning = true }
    }
  }
  const header = { sourceKey: source.sourceKey, workspaceYaml, metadataWarning }
  return new Blob([JSON.stringify(header), '\n', file], { type: 'application/x-shadow-copilot' })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function meta(value: unknown): value is Meta {
  return record(value) && typeof value.id === 'string' && /^[a-f0-9]{64}$/.test(value.id)
    && typeof value.title === 'string' && typeof value.importedAt === 'string'
    && [value.folderId, value.sourceKey, value.sourceSessionId, value.sourceFolder, value.rawHash].every(v => v === undefined || typeof v === 'string')
    && [value.partial, value.paged, value.rawOnly, value.folderConflict, value.metadataWarning].every(v => v === undefined || typeof v === 'boolean')
    && [value.turns, value.sourceLines, value.sourceBytes].every(n => n === undefined || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0))
    && [value.count, value.skipped, value.incomplete, value.truncated].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
}
function saved(value: unknown, previewId: string, sourceKey?: string) {
  if (!meta(value) || value.id !== previewId || (sourceKey !== undefined && value.sourceKey !== sourceKey)
    || !('sessionId' in value) || typeof value.sessionId !== 'string' || !/^web:chat-[\w-]+$/.test(value.sessionId)
    || !('duplicate' in value) || typeof value.duplicate !== 'boolean'
    || ('workspaceWarning' in value && typeof value.workspaceWarning !== 'boolean')) throw new Error('save')
  return { sessionId: value.sessionId, duplicate: value.duplicate,
    workspaceWarning: 'workspaceWarning' in value && value.workspaceWarning === true }
}

export function importClient(apiBase: string, projectId: string, signal: AbortSignal) {
  async function request(path = '', method = 'GET', body?: Blob | string): Promise<unknown> {
    if (!projectId) throw new Error('project')
    const headers = new Headers({ 'X-Shadow-Import-Project': encodeURIComponent(projectId) })
    if (body) headers.set('Content-Type', typeof body === 'string' ? 'application/json'
      : body instanceof File ? 'text/plain;charset=utf-8' : body.type)
    const response = await fetch(apiUrl(apiBase, `/api/session-imports${path}`), {
      method, headers, body, signal, cache: 'no-store', redirect: 'error',
    })
    if (response.status === 413) throw new Error('too_large')
    const result: unknown = await response.json()
    signal.throwIfAborted()
    if (!response.ok) throw new Error(record(result) && typeof result.error === 'string' ? result.error : 'request')
    return result
  }
  return {
    async devices() {
      const data = await request('/devices')
      if (!record(data) || !Array.isArray(data.devices)) throw new Error('devices')
      return data.devices.map(value => {
        if (!record(value) || typeof value.nodeId !== 'string' || !value.nodeId || typeof value.name !== 'string'
          || (value.role !== 'main' && value.role !== 'child') || typeof value.available !== 'boolean') throw new Error('devices')
        return { nodeId: value.nodeId, name: value.name, role: value.role as 'main' | 'child', available: value.available }
      })
    },
    async scan(nodeId: string, path: string) {
      const data = await request('/device', 'POST', JSON.stringify({ action: 'scan', nodeId, path }))
      if (!record(data) || !Array.isArray(data.keys) || typeof data.indexPresent !== 'boolean') throw new Error('scan')
      const keys = data.keys.map(item => {
        if (!record(item) || typeof item.key !== 'string' || !item.key || typeof item.log !== 'boolean' || typeof item.workspace !== 'boolean') throw new Error('scan')
        if ((item.partial !== undefined && typeof item.partial !== 'boolean') || (item.partial && item.log)
          || (item.turns !== undefined && (typeof item.turns !== 'number' || !Number.isSafeInteger(item.turns) || item.turns < 0))) throw new Error('scan')
        return { key: item.key, log: item.log, workspace: item.workspace, partial: item.partial, turns: item.turns }
      })
      if (data.indexWarning !== undefined && typeof data.indexWarning !== 'boolean') throw new Error('scan')
      return { keys, indexPresent: data.indexPresent, indexWarning: data.indexWarning }
    },
    async previewDevice(nodeId: string, path: string, key: string, partial?: boolean, workspace?: boolean) {
      const data = await request('/device', 'POST', JSON.stringify({ action: 'preview', nodeId, path, key, partial, workspace }))
      if (!meta(data) || data.sourceKey !== key) throw new Error('preview')
      return data
    },
    async saveDevice(nodeId: string, path: string, key: string, previewId: string, partial?: boolean, workspace?: boolean) {
      const data = await request('/device', 'POST', JSON.stringify({ action: 'import', nodeId, path, key, previewId, partial, workspace }))
      return saved(data, previewId, key)
    },
    async preview(file: File, source?: DirectorySource) {
      const data = await request('/preview', 'POST', await sourceBody(file, source))
      if (!meta(data)) throw new Error('preview')
      return data
    },
    async save(file: File, previewId: string, source?: DirectorySource) {
      const data = await request(`?${new URLSearchParams({ previewId })}`, 'POST', await sourceBody(file, source))
      return saved(data, previewId, source?.sourceKey)
    },
  }
}
