import type { InstallationContextV1 } from './installation-context.ts'
import type { importClient, Meta } from './session-imports.ts'

type Client = ReturnType<typeof importClient>
export type SourceDevice = Awaited<ReturnType<Client['devices']>>[number]
export const defaultSourcePath = '~/.copilot/session-state'

export function currentSourceDevice(context: InstallationContextV1, devices: SourceDevice[]) {
  const { mode, localNodeId } = context
  // The web fallback identifies itself as Main/local, not the machine hosting the browser.
  if (mode === 'client' || !localNodeId || localNodeId === 'local') return ''
  return devices.find(d => d.available && d.nodeId === localNodeId && d.role === mode)?.nodeId ?? ''
}

interface BatchRow {
  key: string
  partial?: boolean
  turns?: number
  preview?: Meta
  saved?: { archive: Meta; duplicate: boolean }
  error?: string
}

interface BrowserRow extends BatchRow { device?: never; log?: File; workspace?: File }
interface DeviceRow extends BatchRow { device: { nodeId: string; path: string }; log: boolean; workspace: boolean }
export type SourceRow = BrowserRow | DeviceRow

export function deviceSources(nodeId: string, path: string, keys: Pick<DeviceRow, 'key' | 'log' | 'workspace' | 'partial' | 'turns'>[]): DeviceRow[] {
  const device = { nodeId, path }
  return keys.map(({ key, log, workspace, partial, turns }) => ({ key, log, workspace, partial, turns, device }))
}

// FileList exposes no empty directories. Only inspect names, not file contents.
export function collectSources(files: Iterable<File>): BrowserRow[] {
  const rows = new Map<string, BrowserRow>()
  for (const file of files) {
    const parts = file.webkitRelativePath.split('/')
    if (parts[0] === '.copilot') parts.shift()
    if (parts[0] !== 'session-state' || parts.length < 3
      || parts.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) continue
    const key = parts[1]
    const row: BrowserRow = rows.get(key) ?? { key }
    rows.set(key, row)
    if (parts.length !== 3 || parts[2] !== file.name) continue
    if (file.name === 'events.jsonl') row.log = file
    if (file.name === 'workspace.yaml') row.workspace = file
  }
  return [...rows.values()]
}

export function groupKey(row: SourceRow) {
  const meta = row.preview
  return meta?.sourceFolder && !meta.folderConflict ? `folder:${meta.sourceFolder}` : `source:${row.key}`
}

export function sourceCounts(rows: SourceRow[]) {
  const counts = { total: rows.length, imported: 0, existing: 0, missing: 0, partial: 0, unsupported: 0, failed: 0 }
  for (const row of rows) {
    if (row.saved) row.saved.duplicate ? counts.existing++ : counts.imported++
    if (row.partial) counts.partial++
    else if (!row.log) counts.missing++
    // A raw-only archive is also a successful import.
    if ((row.saved?.archive ?? row.preview)?.rawOnly || row.error === 'unsupported_format') counts.unsupported++
    if (row.error) counts.failed++
  }
  return counts
}

export type BatchAction = 'preview' | 'save'
export function pending(rows: SourceRow[], action: BatchAction) {
  return rows.filter((row): row is DeviceRow | (BrowserRow & { log: File }) =>
    (!!row.log || !!row.device && !!row.partial) && !row.saved && !!row.preview === (action === 'save'))
}

export async function runBatch(
  rows: SourceRow[], action: BatchAction, client: Pick<Client, 'preview' | 'save' | 'previewDevice' | 'saveDevice'>,
  signal: AbortSignal, mappings: ReadonlyMap<string, string>, progress: (key: string) => void,
) {
  for (const row of pending(rows, action)) {
    if (signal.aborted) break
    const folderId = mappings.get(groupKey(row))
    // An empty string means explicit archive-only. Never infer a registration from metadata.
    if (action === 'save' && folderId === undefined) continue
    progress(row.key)
    try {
      if (action === 'save' && row.preview) {
        const saved = row.device
          ? await client.saveDevice(row.device.nodeId, row.device.path, row.key, row.preview.id, folderId || undefined, row.partial)
          : await client.save(row.log, row.preview.id, { sourceKey: row.key, workspace: row.workspace }, folderId || undefined)
        if (!signal.aborted) row.saved = saved
      } else {
        const preview = row.device
          ? await client.previewDevice(row.device.nodeId, row.device.path, row.key, row.partial)
          : await client.preview(row.log, { sourceKey: row.key, workspace: row.workspace })
        if (!signal.aborted) row.preview = preview
      }
      if (!signal.aborted) row.error = undefined
    } catch (cause) {
      if (signal.aborted) break
      row.error = cause instanceof Error && cause.message || 'request'
      if (row.error === 'preview_changed') row.preview = undefined
    }
  }
}
