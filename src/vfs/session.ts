import { isSessionNotesTurn, selfSessionMetadata } from '../sessions/session-metadata.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { TopicService } from '../sessions/topics.ts'
import type { VirtualFsHandler, VirtualFsWriteHandler, VirtualFsListHandler, VirtualDirectoryHandler } from './virtual-fs.ts'

/** One namespace for history and current metadata; only self.json is writable. */
export function withSelfSession(
  history: { read: VirtualFsHandler; list: VirtualFsListHandler; directory: VirtualDirectoryHandler },
  self: ReturnType<typeof createSelfSessionHandler>,
) {
  const read: VirtualFsHandler = (path, context, options) => path === 'self.json'
    ? self.read(path, context, options) : history.read(path, context, options)
  const list: VirtualFsListHandler = async (context, options) => {
    const path = options?.subpath
    if (path === 'self.json') return [{ name: 'self.json', content: options?.content === false ? '' : await self.read('self.json', context) }]
    const entries = await history.list(context, options)
    if (!path) entries.unshift({ name: 'self.json', content: options?.content === false ? '' : self.listPreview(context) })
    return entries
  }
  return { read, list, directory: history.directory, write: self.write }
}

/** Current identity only: never accept a caller-supplied session/project target. */
export function createSelfSessionHandler(
  sessions: Pick<SessionManager, 'updateSelfMetadata'>,
  topics: () => Pick<TopicService, 'assertActor'>,
) {
  function snapshot(subpath: string, context: ExecutionContext, preview = false) {
    if (subpath !== 'self.json') throw new Error('Use v:sessions/self.json; arbitrary session metadata paths are not supported.')
    context.signal.throwIfAborted()
    const state = topics().assertActor(context.projectId, context.sessionId)
    const notesAllowed = !preview && isSessionNotesTurn(state, context)
    const metadata = selfSessionMetadata(state)
    // Compare exact edits against the complete snapshot even for a redacted self-check.
    const original = JSON.stringify(metadata, null, 2)
    if (!notesAllowed) delete metadata.sessionNotes
    return { original, notesAllowed, content: notesAllowed ? original : JSON.stringify(metadata, null, 2) }
  }
  const listPreview = (context: ExecutionContext) => snapshot('self.json', context, true).content
  const read: VirtualFsHandler = (subpath, context) => snapshot(subpath, context).content
  const write: VirtualFsWriteHandler = async (subpath, request, context) => {
    const current = snapshot(subpath, context)
    let content = current.content
    const expected = request.match !== undefined ? current.original : undefined
    if (request.match !== undefined) {
      if (!request.match || !content.includes(request.match)) throw new Error('Exact match not found. Reread v:sessions/self.json before editing.')
      if (!request.replaceAll && content.indexOf(request.match) !== content.lastIndexOf(request.match)) throw new Error('Multiple matches found. Use a unique match or flag g.')
      content = request.replaceAll ? content.split(request.match).join(request.content) : content.replace(request.match, () => request.content)
    } else content = request.content
    let value: unknown
    try { value = JSON.parse(content) } catch { throw new Error('Invalid JSON. Write an object with topic (string), focus (string), completed (boolean), sessionNotes (string or null), and/or followUp (null or { next: string, after: integer seconds }).') }
    if (!current.notesAllowed && value && typeof value === 'object' && Object.hasOwn(value, 'sessionNotes')) {
      throw new Error('sessionNotes requires a private Web session user turn')
    }
    context.signal.throwIfAborted()
    await sessions.updateSelfMetadata(context.sessionId, value, expected)
    // Routine focus/completion receipts should not keep echoing local notes.
    return snapshot(subpath, context, true).content
  }
  return { read, write, listPreview }
}
