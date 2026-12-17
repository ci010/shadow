import { COPY_CHUNK, COPY_READ, executeCopyFilesystem } from '../execution/filesystem-copy.ts'
import { executeRemoteFilesystemText } from '../execution/remote-filesystem-client.ts'
import { DEVICE_HOME_WORKDIR } from '../execution/device-home.ts'
import { assertInboxTarget, sendInbox } from '../inbox/transport.ts'
import { isDirectOwnerTurn } from '../sessions/owner-policy.ts'
import { parseOrderedMedia } from '../utils/media-parse.ts'
import type { ExecutionContext } from './context.ts'
import { ToolOutcomeUnknownError } from './tool.ts'

/** Only the selected directory is eligible; never interpret Child paths on Main. */
async function attachmentReader(ctx: ExecutionContext) {
  const remote = ctx.remoteWorkdir
  const readTool = ctx.tools.get('read')
  if (ctx.layerfsWorkdir || remote?.workdirId === DEVICE_HOME_WORKDIR || (!remote && !ctx.cwd) || !readTool) {
    throw new Error('Inbox attachments require read access to the current host-directory workspace. No fallback.')
  }
  if (ctx.folderId) {
    for (const operation of ['filesystem.read', COPY_READ]) {
      const live = await ctx.resolveToolTarget?.(ctx.folderId, operation)
      if (!live || live.layerfsWorkdir || live.remoteWorkdir?.nodeId !== remote?.nodeId ||
          live.remoteWorkdir?.workdirId !== remote?.workdirId || (!remote && live.cwd !== ctx.cwd)) {
        throw new Error('Inbox attachment workspace changed or unavailable. No fallback.')
      }
    }
  }
  // The copy protocol confines each stat/chunk to a regular file without symlink traversal.
  const read = async (args: unknown) => {
    ctx.signal.throwIfAborted()
    return JSON.parse(remote
      ? await executeRemoteFilesystemText({ ...remote, sessionId: ctx.sessionId, turnId: ctx.messageId, signal: ctx.signal }, COPY_READ, args, COPY_CHUNK * 2)
      : await executeCopyFilesystem(ctx.cwd!, ctx.sessionId, COPY_READ, args, ctx.signal))
  }
  return async (path: string, remaining: number) => {
    const denied = ctx.tools.executionDenial('read', { path }) ?? ctx.tools.getExecutionPolicy()?.(readTool, { path }, ctx)
    if (denied) throw new Error(denied)
    if (/[\\:\x00-\x1f\x7f]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..') || /^\.tmp(?:\/|$)/i.test(path)) {
      throw new Error('Use a workspace-relative MEDIA: file path with forward slashes, not a URL, alias or absolute path.')
    }
    const { size } = await read({ action: 'stat', path })
    if (!Number.isSafeInteger(size) || size < 0 || size > remaining) throw new Error('Invalid attachment size or total exceeds 16 MiB.')
    const data = Buffer.alloc(size)
    for (let offset = 0; offset < size;) {
      const chunk = await read({ action: 'chunk', path, offset })
      const bytes = typeof chunk.data === 'string' ? Buffer.from(chunk.data, 'base64') : undefined
      if (!bytes?.length || bytes.length > COPY_CHUNK || bytes.length > size - offset || bytes.toString('base64') !== chunk.data) {
        throw new Error('Invalid inbox attachment chunk or file changed during read.')
      }
      offset += bytes.copy(data, offset)
    }
    return { type: 'file' as const, name: path.slice(path.lastIndexOf('/') + 1), data }
  }
}

export async function sendInboxMessage(args: Record<string, unknown>, ctx: ExecutionContext, checkCurrent: () => void,
  transport = { assertInboxTarget, sendInbox }): Promise<string> {
  if (ctx.recoveringToolCall) throw new ToolOutcomeUnknownError('Previous inbox delivery is unknown; not replayed.')
  if (!ctx.projectId || !isDirectOwnerTurn(ctx) || ctx.scriptInvocation || ctx.javascriptInvocation) {
    throw new Error('Inbox delivery requires a direct private owner Web turn.')
  }
  if (Object.keys(args).some(key => key !== 'target' && key !== 'content') || typeof args.target !== 'string' || typeof args.content !== 'string') {
    throw new Error('Inbox messages accept only target and content as strings.')
  }
  checkCurrent()
  transport.assertInboxTarget(args.target)
  const content = parseOrderedMedia(args.content)
  if (!content.length) throw new Error('Inbox content is empty.')
  let bytes = 0, files = 0
  for (const part of content) {
    if (part.type === 'text') bytes += Buffer.byteLength(part.text)
    else files++
  }
  if (bytes > 64 * 1024 || files > 16) throw new Error('Inbox limit: 64 KiB text and 16 attachments.')
  const parts: Parameters<typeof sendInbox>[2] = []
  let remaining = 16 * 1024 * 1024
  const read = files ? await attachmentReader(ctx) : undefined
  for (const part of content) {
    if (part.type === 'text') parts.push(part)
    else {
      const file = await read!(part.path, remaining)
      parts.push(file)
      remaining -= file.data.length
    }
  }
  ctx.signal.throwIfAborted()
  checkCurrent()
  return JSON.stringify(await transport.sendInbox(args.target, JSON.stringify([ctx.projectId, ctx.sessionId]), parts, ctx.signal))
}
