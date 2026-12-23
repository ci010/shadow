/** An explicit, reviewed excerpt, not a locator for reading an archive or a device path. */
export interface CopilotBackground {
  projectId: string
  folderId: string
  nodeId: string
  workdirId: string
  id: string
  lines: number[]
  summary: string
}

export function parseCopilotBackground(value: unknown): CopilotBackground | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { projectId, folderId, nodeId, workdirId, id, lines, summary } = value as Record<string, unknown>
  if (typeof projectId !== 'string' || !projectId.trim() || typeof folderId !== 'string' || !folderId.trim()
    || typeof nodeId !== 'string' || !nodeId.trim() || typeof workdirId !== 'string' || !workdirId.trim()
    || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)
    || typeof summary !== 'string' || !summary.trim() || summary.length > 6000
    || !Array.isArray(lines) || lines.length > 50 || lines.some(n => !Number.isSafeInteger(n) || n < 1)) return
  return { projectId, folderId, nodeId, workdirId, id, lines: [...lines], summary }
}
