import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { getMimeType } from 'hono/utils/mime'
import type { ChatMessage } from '../providers/provider.ts'
import { resolveSessionLocations } from '../sessions/locality.ts'
import { isOwnerSession } from '../sessions/owner-policy.ts'
import { hasTruncatedLegacyHistory, physicalSessionId } from '../sessions/session-identity.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { validatedImageFromDataUrl } from '../utils/image-input.ts'
import { parseMediaFromContent } from '../utils/media-parse.ts'
import { sessionWorkspacePath } from '../utils/paths.ts'
import type { SessionSource } from './expose.ts'

type Snapshot = Awaited<ReturnType<SessionSource['read']>>
type Attachment = Snapshot['attachments'][number]

// Only the host's separate Web metadata part establishes human provenance.
// In particular, never treat a pasted [file: ...] in the payload as an upload.
const webSender = /^<sender id="web-user" name="web-user" chat="direct"(?: client-device="[^"]*")?(?: web-request-id="[a-f0-9-]{36}")? \/>$/
const maxBytes = 16 * 1024 * 1024 // expose.ts wire limit

function publicText(text: string): string {
  // A slash inside a token is not a path root: keep fractions, XML closing
  // tags, repository-relative names, URLs and virtual Shadow references intact.
  return text.replace(/\[file: [^\r\n]*?\]/gi, '[attachment]')
    .replace(/(?<=^|[\s`"'([{=:：，。])(?:file:\/\/|[a-z]:[\\/]|\\\\|~?\/(?!\/))[^\s`"'<>)\]}]+/gi, '[path]')
}

function keyFor(id: string, identity: string | Uint8Array): string {
  return createHash('sha256').update(id).update('\0').update(identity).digest('hex')
}

// Accept only explicit references, never a directory listing, workdir-relative
// fallback, URL, or caller-supplied filename. Match before touching the disk.
async function upload(root: string, id: string, ref: string, wanted?: string) {
  const prefix = join(root, 'uploads') + sep
  const relative = ref.startsWith(prefix) ? ref.slice(prefix.length).split(sep).join('/')
    : ref.startsWith('uploads/') ? ref.slice('uploads/'.length) : ''
  const match = /^(archived\/)?([^/\\:\x00-\x1f]+)$/u.exec(relative)
  if (!match || /^[. ]|[. ]$/.test(match[2])) return
  const dir = join(root, 'uploads')
  const directories = [dirname(root), root, dir]
  if (match[1]) directories.push(join(dir, 'archived'))
  const path = join(dir, relative)
  const revisionOf = (info: BigIntStats) => {
    if (!info.isFile() || info.nlink !== 1n || info.size > maxBytes) return
    return `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`
  }
  const verify = async () => {
    for (const directory of directories) if (!(await lstat(directory)).isDirectory()) return
    return revisionOf(await lstat(path, { bigint: true }))
  }
  const revision = await verify()
  if (!revision) return
  const key = keyFor(id, `${relative}\0${revision}`)
  const name = match[2].replace(/^(?:web_[a-f0-9-]{36}_|[a-f0-9]{12}-)/i, '') || 'attachment'
  const attachment = { key, name, mime: getMimeType(name) ?? 'application/octet-stream' }
  if (wanted !== key) return { attachment }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat({ bigint: true })
    if (revisionOf(info) !== revision || revision !== await verify()) return
    const bytes = Buffer.alloc(Number(info.size))
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) return
      offset += bytesRead
    }
    if (revision === await verify()) return { attachment, bytes }
  } finally { await file.close() }
}

export function createSessionSource(sessions: SessionManager): SessionSource {
  function eligible(id: string) {
    if (!/^web:[a-zA-Z0-9_-]+$/.test(id)) return
    const state = sessions.getSessionState(id)
    if (!state || state.sessionId !== id || !sessions.projectId || !isOwnerSession(state, sessions.projectId)
      || state.automaticWork
      || state.channelSource || state.channelBoundary || state.serviceGeneration || state.retirement
      || sessions.isManagedConversation(id) || hasTruncatedLegacyHistory(state)) return
    return state
  }

  async function project(id: string, wanted?: string) {
    const state = eligible(id)
    if (!state) throw new Error('Session unavailable')
    sessions.assertFolderAccess(id)
    // Web uploads always target Main session data, even with a Child or
    // LayerFS workdir. Assistant MEDIA directives have no such guarantee.
    const sessionDataDir = sessionWorkspacePath(sessions.workspace, id)
    const { workdir } = resolveSessionLocations(sessions.workspace, state, undefined, sessions.workdirLookup)
    const ownsUploads = !state.workspaceRoot || state.workspaceRoot === id
    const local = workdir.available && workdir.locality === 'local'
    const snapshot: Snapshot = { messages: [], attachments: [] }
    const files = new Map<string, Attachment>()
    let bytes: Uint8Array | undefined
    async function add(ref: string) {
      if (!ownsUploads) return
      if (!local && !ref.startsWith(join(sessionDataDir, 'uploads') + sep) && !/^uploads\/web_[a-f0-9-]{36}_/i.test(ref)) return
      const entry = await upload(sessionDataDir, id, ref, wanted).catch(() => undefined)
      if (!entry) return
      files.set(entry.attachment.key, entry.attachment)
      if (entry.bytes) bytes = entry.bytes
    }
    let humanTurn = false
    async function append(message: ChatMessage) {
      const { role, content } = message
      let text: string
      if (role === 'user') {
        if (!Array.isArray(content) || content[0]?.type !== 'text' || !webSender.test(content[0].text)
          || content[1]?.type !== 'text') {
          if (message.name !== 'runtime-context' && message.name !== '__compaction_summary__') humanTurn = false
          return
        }
        humanTurn = true
        text = content[1].text.replace(/\n\n<workflow-reference-context>\nHost-resolved identity snapshot at message admission\.[^\n]*\n[^\n]*\n<\/workflow-reference-context>$/, '')
        for (const part of content.slice(2)) {
          if (part.type === 'text') {
            const ref = /^\[file: (.+)\]$/.exec(part.text)?.[1]
            if (ref) await add(ref)
          } else if (part.type === 'image_url') {
            try {
              const url = part.image_url.url
              const { mime } = validatedImageFromDataUrl(url)
              const data = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
              const key = keyFor(id, data)
              files.set(key, { key, name: `image-${key.slice(0, 8)}.${mime.slice(6)}`, mime })
              if (key === wanted) bytes = data
            } catch { /* Missing, malformed and external images are never fetched. */ }
          }
        }
      } else if (role === 'assistant' && !message.name && !message.tool_call_id && typeof content === 'string'
        && (message.responseContext?.userInvolved ?? (humanTurn && !message.tool_calls?.length))) {
        if (!message.tool_calls?.length) humanTurn = false
        // Some legacy providers embedded thought tags in the visible string.
        const visible = content.replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
        const parsed = parseMediaFromContent(visible)
        text = parsed.text
        if (local) for (const ref of parsed.media ?? []) await add(ref)
      } else return
      text = publicText(text)
      if (text) snapshot.messages.push({ role, text })
    }
    // Physical reads skip the default history cap, model-only continuity and
    // inherited fork context. Always replay the persisted segments afresh.
    const last = state.segmentIndex
    // BaseSession persists each candidate before deciding whether to send it.
    // Look ahead one record before projecting either its text or its media.
    let candidate: ChatMessage | undefined
    for (let index = 0; index <= last; index++) {
      const { messages } = await sessions.getHistory(id, { physicalId: physicalSessionId(state, index) })
      for (const message of messages) {
        if (candidate) {
          const rejected = candidate.tool_calls?.length
            ? message.role === 'tool' && message.content === 'Not executed: corrective context arrived during inference. Reassess before issuing tools.'
            : message.role === 'user' && (message.name === '__work_realignment__' || message.name === '__session_follow_up__')
          if (!rejected) await append(candidate)
          candidate = undefined
          if (rejected) continue
        }
        if (message.role === 'assistant') candidate = message
        else await append(message)
      }
    }
    if (candidate) await append(candidate)
    if (!eligible(id)) throw new Error('Session unavailable')
    sessions.assertFolderAccess(id)
    snapshot.attachments = [...files.values()]
    return { snapshot, bytes }
  }

  return {
    title(id) {
      const state = eligible(id)
      if (!state) return
      // The owner route also uses title() to find an existing publication for
      // revocation. Never require a live workdir for that operation.
      try { sessions.assertFolderAccess(id) } catch { return state.exposureId ? 'Conversation' : undefined }
      return publicText(state.topic || state.name || state.generatedTitle || '').trim() || 'Conversation'
    },
    async read(id) { return (await project(id)).snapshot },
    async attachment(id, key) {
      if (!/^[a-f0-9]{64}$/.test(key) || !eligible(id)) return
      return (await project(id, key)).bytes
    },
  }
}
