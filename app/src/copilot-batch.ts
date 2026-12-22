import type { importClient, Meta } from './session-imports.ts'

export interface SourceRow {
  key: string
  log?: File
  workspace?: File
  preview?: Meta
  saved?: { archive: Meta; duplicate: boolean }
  error?: string
}

// FileList exposes no empty directories. Only inspect names, not file contents.
export function collectSources(files: Iterable<File>): SourceRow[] {
  const rows = new Map<string, SourceRow>()
  for (const file of files) {
    const parts = file.webkitRelativePath.split('/')
    if (parts[0] === '.copilot') parts.shift()
    if (parts[0] !== 'session-state' || parts.length < 3
      || parts.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) continue
    const key = parts[1]
    const row: SourceRow = rows.get(key) ?? { key }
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
  const counts = { total: rows.length, imported: 0, existing: 0, missing: 0, unsupported: 0, failed: 0 }
  for (const row of rows) {
    if (row.saved) row.saved.duplicate ? counts.existing++ : counts.imported++
    if (!row.log) counts.missing++
    // A raw-only archive is also a successful import.
    if ((row.saved?.archive ?? row.preview)?.rawOnly || row.error === 'unsupported_format') counts.unsupported++
    if (row.error) counts.failed++
  }
  return counts
}

export type BatchAction = 'preview' | 'save'
export function pending(rows: SourceRow[], action: BatchAction) {
  return rows.filter(row => row.log && !row.saved && !!row.preview === (action === 'save'))
}

export async function runBatch(
  rows: SourceRow[], action: BatchAction, client: Pick<ReturnType<typeof importClient>, 'preview' | 'save'>,
  signal: AbortSignal, mappings: ReadonlyMap<string, string>, progress: (key: string) => void,
) {
  for (const row of pending(rows, action)) {
    if (signal.aborted) break
    const folderId = mappings.get(groupKey(row))
    // An empty string means explicit archive-only. Never infer a registration from metadata.
    if (!row.log || (action === 'save' && folderId === undefined)) continue
    progress(row.key)
    const source = { sourceKey: row.key, workspace: row.workspace }
    try {
      if (action === 'save' && row.preview) {
        const saved = await client.save(row.log, row.preview.id, source, folderId || undefined)
        if (!signal.aborted) row.saved = saved
      } else {
        const preview = await client.preview(row.log, source)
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
