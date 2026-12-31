import { createHash } from 'node:crypto'
import { constants, openAsBlob } from 'node:fs'
import { uploadHeader } from '../utils/chat-image-file.ts'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImageContentPart } from '../providers/provider.ts'
import { displayImageId } from '../sessions/display-images.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import type { SessionReader } from '../sessions/ports.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { MAX_CHAT_IMAGE_BYTES, validateChatImage } from '../utils/image-input.ts'
import { imageVariant } from '../utils/image-variants.ts'
import { sessionWorkspacePath } from '../utils/paths.ts'

type ImageHistory = Pick<SessionReader, 'getHistory' | 'historyLogStamp' | 'readSessionState' | 'assertHistoricalFolderAccess'>

// Cache only derived pixels. Possession of a digest never grants read access:
// every request first resolves the exact part in the authorized history.
const variantCaches = new WeakMap<ImageHistory, Map<string, Uint8Array>>()
const reading = new WeakMap<ImageHistory, Map<string, Promise<Map<string, ImageContentPart>>>>()
const maxCacheBytes = 16 * 1024 * 1024

// Cache at most one bounded segment per Project. A changed log stamp (including
// same-ID recreation) invalidates it. Never cache a fork's combined logical view.
const segments = new WeakMap<ImageHistory, { key: string; index: Map<string, ImageContentPart> }>()
async function findImage(sessions: ImageHistory, state: SessionState, segment: number, imageId: string) {
  const id = state.sessionId
  const physicalId = physicalSessionId(state, segment)
  const stamp = await sessions.historyLogStamp(id, segment)
  const key = JSON.stringify([id, physicalId, stamp])
  const cached = segments.get(sessions)
  let reads = reading.get(sessions)
  if (!reads) reading.set(sessions, reads = new Map())
  let read = stamp && cached?.key === key ? Promise.resolve(cached.index) : reads.get(key)
  if (!read) {
    read = sessions.getHistory(id, { physicalId }).then(async ({ messages }) => {
      const index = new Map<string, ImageContentPart>()
      let size = 0
      for (const message of messages) {
        if (message.role === 'system' || !Array.isArray(message.content)) continue
        for (const part of message.content) if (part?.type === 'image_url') {
          const digest = displayImageId(part)
          if (digest) { index.set(digest, part); size += part.image_url.url.length }
        }
      }
      if (stamp && size <= maxCacheBytes && index.size <= 256 && await sessions.historyLogStamp(id, segment) === stamp) {
        segments.set(sessions, { key, index })
      }
      return index
    }).finally(() => reads.delete(key))
    reads.set(key, read)
  }
  const part = (await read).get(imageId)
  if (part) return { part, owner: state.workspaceRoot ?? id }
  // A Web fork may also display a prefix of the parent. Verify both membership
  // in that exact prefix and the parent identity, never use a path from history.
  const parent = state.parent
  if (!id.startsWith('web:') || segment !== 0 || state.segmentIndex !== 0 || !parent?.physicalId || parent.index == null) return
  const source = await sessions.readSessionState(parent.id)
  const index = Number(/-(\d+)$/.exec(parent.physicalId)?.[1])
  if (!source || source.retirement || source.sessionId !== parent.id || !Number.isSafeInteger(index) || index > source.segmentIndex
    || physicalSessionId(source, index) !== parent.physicalId) return
  await sessions.assertHistoricalFolderAccess(parent.id)
  const { messages } = await sessions.getHistory(id, { maxMessages: Number.MAX_SAFE_INTEGER })
  for (const message of messages) if (message.role !== 'system' && Array.isArray(message.content)) {
    for (const item of message.content) if (item.type === 'image_url' && displayImageId(item) === imageId) {
      return { part: item, owner: source.workspaceRoot ?? parent.id, inherited: parent.id }
    }
  }
}

async function uploadBytes(root: string, source: NonNullable<ImageContentPart['originalUpload']>, signal: AbortSignal) {
  // No path from a client or a Child. Even saved metadata is untrusted.
  if (!/^web_[a-f0-9-]{36}_[^/\\:\0\r\n]+$/.test(source.name) || !/^[a-f0-9]{64}$/.test(source.sha256)) return
  const dir = join(root, 'uploads')
  if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory()) return
  const path = join(dir, source.name)
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1 || !before.size) return
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size || stat.nlink !== 1) return
    const { mime } = await uploadHeader(file)
    // A file-backed Blob checks for changes on every read. Verify the exact
    // original before returning it without retaining a full-size JS buffer.
    const bytes = await openAsBlob(path, { type: mime })
    const after = await lstat(path)
    if (after.ino !== stat.ino || after.dev !== stat.dev || after.nlink !== 1 || after.ctimeMs !== stat.ctimeMs) return
    const hash = createHash('sha256')
    await bytes.stream().pipeTo(new WritableStream({ write(chunk) { hash.update(chunk) } }), { signal })
    if (hash.digest('hex') === source.sha256) return { bytes, mime }
  } finally { await file.close() }
}

async function load(sessions: ImageHistory, root: string, part: ImageContentPart, id: string,
  variant: 'thumb' | 'preview' | 'original', signal: AbortSignal) {
  const key = `${id}:${variant}`
  let cache = variantCaches.get(sessions)
  if (!cache) variantCaches.set(sessions, cache = new Map())
  const cached = cache.get(key)
  if (cached) {
    cache.delete(key); cache.set(key, cached)
    return { bytes: cached, mime: 'image/webp' }
  }
  const url = part.image_url.url
  // Bound old or malformed rows before decoding them. Never fetch a remote URL.
  if (url.length > Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4 + 64) return
  const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
  const { mime } = validateChatImage(bytes)
  if (variant === 'original') {
    if (!part.originalUpload || createHash('sha256').update(bytes).digest('hex') === part.originalUpload.sha256) return { bytes, mime }
    return uploadBytes(root, part.originalUpload, signal)
  }
  const derived = await imageVariant(bytes, variant, signal)
  if (!derived) return { bytes, mime }
  if (derived.length <= maxCacheBytes) {
    cache.set(key, derived)
    let size = 0
    for (const value of cache.values()) size += value.length
    for (const [old, value] of cache) {
      if (size <= maxCacheBytes && cache.size <= 256) break
      cache.delete(old); size -= value.length
    }
  }
  return { bytes: derived, mime: 'image/webp' }
}

export async function historyImageResponse(sessions: ImageHistory, home: string, request: Request,
  authorize: (request: Request) => boolean | Promise<boolean>): Promise<Response> {
  const query = new URL(request.url).searchParams
  const id = query.get('sessionId'), imageId = query.get('imageId'), segment = query.get('segment'), variant = query.get('variant')
  const unavailable = (status = 404) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
  if (!id || !imageId || !/^[a-f0-9]{64}$/.test(imageId) || !segment || !/^(0|[1-9]\d*)$/.test(segment)
    || !Number.isSafeInteger(Number(segment)) || query.has('path') || query.has('chatId')
    || !['sessionId', 'imageId', 'segment', 'variant'].every(k => query.getAll(k).length === 1)
    || (variant !== 'thumb' && variant !== 'preview' && variant !== 'original')) return unavailable(400)
  try {
    const state = await sessions.readSessionState(id)
    if (!state || state.sessionId !== id || state.retirement || Number(segment) > state.segmentIndex) return unavailable()
    await sessions.assertHistoricalFolderAccess(id)
    const physical = physicalSessionId(state, Number(segment))
    const found = await findImage(sessions, state, Number(segment), imageId)
    if (!found) return unavailable()
    const owner = state.workspaceRoot ?? id
    const result = await load(sessions, sessionWorkspacePath(home, found.owner), found.part, imageId, variant, request.signal)
    if (found.inherited) await sessions.assertHistoricalFolderAccess(found.inherited)
    if (!result) return unavailable()
    const after = await sessions.readSessionState(id)
    if (!after || after.sessionId !== id || after.retirement || (after.workspaceRoot ?? id) !== owner
      || after.segmentIndex < Number(segment) || physicalSessionId(after, Number(segment)) !== physical) return unavailable()
    await sessions.assertHistoricalFolderAccess(id)
    if (!await authorize(request)) return unavailable(403)
    const body = result.bytes instanceof Blob ? result.bytes : new Uint8Array(result.bytes)
    return new Response(request.method === 'HEAD' ? null : body, { headers: {
      'Content-Type': result.mime, 'Content-Length': String(body instanceof Blob ? body.size : body.byteLength),
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } })
  } catch { return unavailable() }
}
