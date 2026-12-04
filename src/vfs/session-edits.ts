import type { SessionManager } from '../sessions/session-manager.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { sessionEditPatchPath } from '../sessions/file-change-path.ts'
import { navigationPage } from './knowledge.ts'

type SessionHistoryReader = Pick<SessionManager, 'getHistory' | 'getSessionState'> &
  Partial<Pick<SessionManager, 'readSessionState' | 'getFileChanges'>>

async function resolveSessionTarget(
  sessions: SessionHistoryReader,
  rawId: string,
  context: ExecutionContext,
) {
  const id = rawId === 'self' ? context.sessionId : rawId
  if (!id || id.includes('/') || !sessions.getFileChanges) throw new Error('Session edit index unavailable.')
  context.signal.throwIfAborted()
  const state = await (sessions.readSessionState?.(id) ?? sessions.getSessionState(id))
  if (!state || state.projectId !== context.projectId) throw new Error('Unknown Project session.')
  // Use the same history access route before reading the ledger. No file paths are opened.
  await sessions.getHistory(id, { maxMessages: 1 })
  context.signal.throwIfAborted()
  return { id, routeId: rawId === 'self' ? 'self' : id, state }
}

export async function sessionEdits(sessions: SessionHistoryReader, path: string, context: ExecutionContext): Promise<string> {
  const { route, offset, limit } = navigationPage(path)
  const rawId = route.slice(0, -'/edits'.length)
  const { id, routeId, state } = await resolveSessionTarget(sessions, rawId, context)
  const page = await sessions.getFileChanges!(id, offset, Math.min(limit, 30), context.signal)
  if (!page) throw new Error('Session edit index unavailable.')
  const references = new Map<string, string>()
  const needed = new Set(page.changes.map(change => change.toolCallId))
  for (let segment = 0; needed.size && segment <= state.segmentIndex; segment++) {
    context.signal.throwIfAborted()
    const physical = physicalSessionId(state, segment)
    const { messages } = await sessions.getHistory(id, { physicalId: physical, maxMessages: Number.MAX_SAFE_INTEGER })
    for (const message of messages) if (message.role === 'assistant') for (const call of message.tool_calls ?? []) {
      if (!needed.delete(call.id)) continue
      references.set(call.id, `v:sessions/${physical}/calls/${encodeURIComponent(call.id)}`)
    }
  }
  const size = Math.min(limit, 30)
  return JSON.stringify({ offset, limit: size, total: page.total,
    next: offset + size < page.total ? `v:sessions/${routeId}/edits?offset=${offset + size}&limit=${size}` : null,
    note: 'Recorded edits only; no current file reads. Patch paths are available for the current session only. Missing history references and timestamps are not inferred.',
    items: page.changes.map(change => ({ editId: change.id, file: change.path, when: change.timestamp ?? null,
      mode: change.mode, patchStatus: change.unavailable ?? (change.patch ? 'recorded' : 'no changes'),
      patchPath: id === context.sessionId ? sessionEditPatchPath(change.id) : null,
      history: references.get(change.toolCallId) ?? null,
    })) }, null, 2)
}

export async function sessionFiles(sessions: SessionHistoryReader, path: string, context: ExecutionContext): Promise<string> {
  const { route, offset, limit } = navigationPage(path)
  const rawId = route.slice(0, -'/files'.length)
  const { id, routeId } = await resolveSessionTarget(sessions, rawId, context)
  const page = await sessions.getFileChanges!(id, 0, Number.MAX_SAFE_INTEGER, context.signal)
  if (!page) throw new Error('Session file index unavailable.')
  const aggregated = new Map<string, {
    file: string
    mode: string
    when: string | null
    editCount: number
    latestEditId: string
    patchPath: string | null
  }>()
  // page.changes is newest-first; the first seen entry per file has the latest edit.
  for (const change of page.changes) {
    const existing = aggregated.get(change.path)
    if (existing) {
      existing.editCount++
      continue
    }
    aggregated.set(change.path, {
      file: change.path,
      mode: change.mode,
      when: change.timestamp ?? null,
      editCount: 1,
      latestEditId: change.id,
      patchPath: id === context.sessionId ? sessionEditPatchPath(change.id) : null,
    })
  }
  const allItems = [...aggregated.values()]
  const size = Math.min(limit, 100)
  const items = allItems.slice(offset, offset + size)
  return JSON.stringify({
    offset,
    limit: size,
    total: allItems.length,
    next: offset + size < allItems.length ? `v:sessions/${routeId}/files?offset=${offset + size}&limit=${size}` : null,
    note: 'Aggregated modified files from recorded session edits only; no current file reads. Patch paths are available for the current session only.',
    items,
  }, null, 2)
}
