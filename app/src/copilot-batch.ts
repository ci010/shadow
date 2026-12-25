import type { InstallationContextV1 } from './installation-context.ts'
import type { importClient } from './session-imports.ts'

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
  saved?: Awaited<ReturnType<Client['save']>>
  error?: string
}

interface BrowserRow extends BatchRow { device?: never; single?: boolean; log?: File; workspace?: File }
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

export function sourceCounts(rows: SourceRow[]) {
  const counts = { total: rows.length, imported: 0, existing: 0, missing: 0, partial: 0, workspaceWarnings: 0, failed: 0 }
  for (const row of rows) {
    if (row.saved) row.saved.duplicate ? counts.existing++ : counts.imported++
    if (row.saved?.workspaceWarning) counts.workspaceWarnings++
    if (row.partial) counts.partial++
    else if (!row.log) counts.missing++
    if (row.error) counts.failed++
  }
  return counts
}

export function pendingImport(row: SourceRow) {
  return (row.log || row.partial) && !row.saved && row.error !== 'unsupported_format' && row.error !== 'too_large'
}

// Always obtain a fresh preview in the same Project as the write, including on retry.
export async function runBatch(
  rows: SourceRow[], client: Pick<Client, 'preview' | 'save' | 'previewDevice' | 'saveDevice'>,
  signal: AbortSignal, progress: (index: number, total: number) => void,
) {
  const pending = rows.filter(pendingImport)
  for (const [index, row] of pending.entries()) {
    if (signal.aborted) break
    progress(index + 1, pending.length)
    try {
      if (row.device) {
        const { nodeId, path } = row.device
        const preview = await client.previewDevice(nodeId, path, row.key, row.partial, row.workspace)
        if (signal.aborted) break
        const result = await client.saveDevice(nodeId, path, row.key, preview.id, row.partial, row.workspace)
        if (signal.aborted) break
        row.saved = result
      } else if (row.log) {
        const source = row.single ? undefined : { sourceKey: row.key, workspace: row.workspace }
        const preview = await client.preview(row.log, source)
        if (signal.aborted) break
        const result = await client.save(row.log, preview.id, source)
        if (signal.aborted) break
        row.saved = result
      }
      row.error = undefined
    } catch (cause) {
      if (signal.aborted) break
      row.error = cause instanceof Error && cause.message || 'request'
    }
  }
}
