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
export interface ImportedEvent {
  line: number
  kind: 'user' | 'assistant' | 'call' | 'result'
  text: string
  tool?: string
  callId?: string
  status?: 'success' | 'failed' | 'unknown' | 'missing'
}
export const maxLines = 50
export const maxLength = 6000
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
function event(value: unknown): value is ImportedEvent {
  return record(value) && typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line > 0
    && typeof value.kind === 'string' && ['user', 'assistant', 'call', 'result'].includes(value.kind)
    && typeof value.text === 'string' && [value.tool, value.callId].every(v => v === undefined || typeof v === 'string')
    && (value.status === undefined || (typeof value.status === 'string' && ['success', 'failed', 'unknown', 'missing'].includes(value.status)))
}

export function importClient(apiBase: string, projectId: string, signal: AbortSignal) {
  async function request(path = '', method = 'GET', body?: Blob | string, cancel?: AbortSignal): Promise<unknown> {
    if (!projectId) throw new Error('project')
    const headers = new Headers({ 'X-Shadow-Import-Project': projectId })
    if (body) headers.set('Content-Type', typeof body === 'string' ? 'application/json'
      : body instanceof File ? 'text/plain;charset=utf-8' : body.type)
    const response = await fetch(apiUrl(apiBase, `/api/session-imports${path}`), {
      method, headers, body, signal: cancel ? AbortSignal.any([signal, cancel]) : signal, cache: 'no-store', redirect: 'error',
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
    async previewDevice(nodeId: string, path: string, key: string, partial?: boolean) {
      const data = await request('/device', 'POST', JSON.stringify({ action: 'preview', nodeId, path, key, partial }))
      if (!meta(data) || data.sourceKey !== key) throw new Error('preview')
      return data
    },
    async saveDevice(nodeId: string, path: string, key: string, previewId: string, folderId?: string, partial?: boolean) {
      const data = await request('/device', 'POST', JSON.stringify({ action: 'import', nodeId, path, key, previewId, folderId, partial }))
      if (!meta(data) || data.id !== previewId || data.sourceKey !== key || !('duplicate' in data) || typeof data.duplicate !== 'boolean') throw new Error('save')
      return { archive: data, duplicate: data.duplicate }
    },
    async list() {
      const data = await request()
      if (!record(data) || !Array.isArray(data.archives) || !data.archives.every(meta)) throw new Error('list')
      return data.archives
    },
    async preview(file: File, source?: DirectorySource) {
      const data = await request('/preview', 'POST', await sourceBody(file, source))
      if (!meta(data)) throw new Error('preview')
      return data
    },
    async pageForLine(id: string, line: number) {
      const data = await request(`/${encodeURIComponent(id)}/line?line=${line}`)
      if (!record(data) || typeof data.page !== 'number' || !Number.isSafeInteger(data.page) || data.page < 1) throw new Error('source')
      return data.page
    },
    async source(id: string, page: number) {
      const data = await request(`/${encodeURIComponent(id)}/source?page=${page}`)
      if (!record(data) || typeof data.text !== 'string' || typeof data.pages !== 'number' || !Number.isSafeInteger(data.pages)
        || data.pages < page || typeof data.startLine !== 'number' || !Number.isSafeInteger(data.startLine) || data.startLine < 1) throw new Error('source')
      return { text: data.text, pages: data.pages, startLine: data.startLine }
    },
    async map(id: string, folderId: string | null) {
      const data = await request(`/${encodeURIComponent(id)}/workspace`, 'PATCH', JSON.stringify({ folderId }))
      if (!meta(data) || data.id !== id || (data.folderId ?? null) !== folderId) throw new Error('mapping')
      return data
    },
    async save(file: File, previewId: string, source?: DirectorySource, folderId?: string) {
      const params = new URLSearchParams({ previewId })
      if (folderId) params.set('folderId', folderId)
      const data = await request(`?${params}`, 'POST', await sourceBody(file, source))
      if (!meta(data) || !('duplicate' in data) || typeof data.duplicate !== 'boolean') throw new Error('save')
      return { archive: data, duplicate: data.duplicate }
    },
    async timeline(id: string, page: number, query: string, cancel?: AbortSignal) {
      const data = await request(`/${encodeURIComponent(id)}/timeline`, 'POST', JSON.stringify({ page, query }), cancel)
      if (!record(data) || !Array.isArray(data.events) || data.events.length > 20 || typeof data.total !== 'number'
        || !Number.isSafeInteger(data.total) || data.total < data.events.length) throw new Error('timeline')
      const events = data.events.map(item => {
        if (!event(item) || !('index' in item) || typeof item.index !== 'number' || !Number.isSafeInteger(item.index) || item.index < 0) throw new Error('timeline')
        return { ...item, index: item.index }
      })
      return { events, total: data.total }
    },
    async open(id: string) {
      const data = await request(`/${encodeURIComponent(id)}`)
      if (!meta(data) || data.id !== id || !('events' in data) || !Array.isArray(data.events) || !data.events.every(event)) throw new Error('open')
      return { archive: data, events: data.events as ImportedEvent[] }
    },
    async remove(id: string) {
      const data = await request(`/${encodeURIComponent(id)}`, 'DELETE')
      if (!record(data) || data.ok !== true) throw new Error('delete')
    },
  }
}

// Give every selected line room; never silently omit a late selection.
export function excerpts(events: ImportedEvent[]) {
  if (!events.length || events.length > maxLines) throw new RangeError('selection')
  const budget = Math.floor((maxLength + 2) / events.length) - 2
  let clipped = false
  const text = events.map(event => {
    const label = [event.kind, event.status].filter(Boolean).join(' ')
    const entry = `#${event.line} [${label}] ${event.tool ? event.tool + ': ' : ''}${event.text}`
    if (entry.length <= budget) return entry
    clipped = true
    return entry.slice(0, budget - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
  }).join('\n\n')
  return { text, clipped, lines: [...new Set(events.map(e => e.line))] }
}

// Textareas normalize CRLF/lone CR to LF. Resolve their offsets against the
// original string, whose JSONL line delimiter is LF, without adding labels.
export function sourceSelection(text: string, startLine: number, start: number, end: number) {
  let offset = 0, line = startLine, first = startLine, from = 0
  for (let index = 0; index < end && offset < text.length; index++) {
    if (index === start) { from = offset; first = line }
    if (text[offset] === '\r' && text[offset + 1] === '\n') offset++
    if (text[offset++] === '\n' && index + 1 < end) line++
  }
  if (end <= start || offset - from > maxLength || line - first >= maxLines) return undefined
  const excerpt = text.slice(from, offset)
  return { excerpt, lines: Array.from({ length: line - first + 1 }, (_, i) => first + i) }
}
