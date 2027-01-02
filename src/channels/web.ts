import { parseCopilotBackground } from '../shared/copilot-background.ts'
import { parseInputReferences } from '../shared/input-references.ts'
import { isImagePath } from '../utils/image-input.ts'
import { IMAGE_HEADER_BYTES, uploadMime } from '../utils/chat-image-file.ts'
import { imageHeader } from '../utils/image-variants.ts'
import { displayMessage } from '../sessions/display-images.ts'
import { historyImageResponse } from './history-image.ts'
import { presenceReportSchema } from '../sessions/presence.ts'
import { AbstractChannel, ChannelAdmissionError } from './base.ts'
import type { ChannelCapabilities } from './capabilities.ts'
import { createHash, randomUUID } from 'node:crypto'
import { chatMetadataFields, type ChatMetadataVersions } from '../shared/chat-snapshot.ts'
import { HISTORY_DELTA_PREPEND_LIMIT, parseHistoryOffset, withoutVideoState } from '../shared/history-wire.ts'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import type { OutboundMessage } from '../bus/events.ts'
import type { Bus } from '../bus/bus.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import { channelMessageInput, RealtimeAdmissionError, realtimeDestination, validRealtimeId } from '../sessions/input.ts'
import { TEAM_READ_ONLY } from '../sessions/team-message.ts'
import { isRealtimeHub } from '../sessions/realtime-hub.ts'
import { readConversationHistory } from '../sessions/conversation-history.ts'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { compress } from 'hono/compress'
import { nativeMediaKind } from '../video/native-media.ts'
import { hasMediaHeader, MAX_PRIVATE_MEDIA_BYTES, MEDIA_HEADER_BYTES, resolvePrivateMediaUpload } from '../utils/private-media-upload.ts'
import { streamToUploads, sessionWorkspacePath } from '../utils/paths.ts'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { localFolderWorkdirRef, resolveSessionLocations } from '../sessions/locality.ts'
import { resolveNativeVideoPreview } from '../sessions/native-video-preview.ts'
import { FolderError } from '../folders/registry.ts'
import { isConfigObject, parseSessionConfigPatch, type SessionConfigPatch } from '../sessions/config-patch.ts'
import type { RealtimePublisher } from '../realtime/hub.ts'
import type { RealtimeTurnFinishedPayload } from '../realtime/protocol.ts'
import { isCommandReceipt } from '../slash-commands/receipt.ts'
import { signMediaReveal } from '../utils/media-reveal.ts'
import { COPY_READ } from '../execution/filesystem-copy.ts'
import { isMissingMediaFile, mediaFileResponse, remoteMediaResponse } from './media-response.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import { durableMediaRoots, isDurableMediaCandidate, resolveDurableMedia } from './durable-media.ts'
import { executeRemoteFilesystemImage, RemoteFilesystemError } from '../execution/remote-filesystem-client.ts'

class MediaUploadError extends Error {}

// Validate the streamed request before streamToUploads publishes its temp file.
// Count actual bytes even for clients that omit Content-Length.
function checkedMediaStream(name: string, body: ReadableStream<Uint8Array>) {
  const header = new Uint8Array(MEDIA_HEADER_BYTES)
  let size = 0
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (size < header.length) header.set(chunk.subarray(0, header.length - size), size)
      size += chunk.length
      if (size > MAX_PRIVATE_MEDIA_BYTES) throw new MediaUploadError('Audio or video exceeds 128 MiB.')
      controller.enqueue(chunk)
    },
    flush() {
      if (!hasMediaHeader(name, header.subarray(0, size))) throw new MediaUploadError('Invalid audio or video file.')
    },
  }))
}

function outboundPayload(msg: OutboundMessage, segment?: number) {
  if (msg.sessionMessage) return { event: 'session_message', message: displayMessage(withoutVideoState(msg.sessionMessage), segment), media: msg.media }
  const receipt = msg.metadata?.commandReceipt
  if (receipt !== undefined) {
    if (!isCommandReceipt(receipt)) throw new TypeError('Invalid outbound command receipt')
    return { event: 'command_result', done: true, receipt }
  }
  return {
    event: msg.event ?? 'response', content: msg.content, done: msg.done ?? false,
    media: msg.media, usage: msg.usage, toolCall: msg.toolCall,
    ...(typeof msg.metadata?.mediaSource === 'string' ? { mediaSource: msg.metadata.mediaSource } : {}),
    toolCallId: msg.toolCallId, toolName: msg.toolName,
    responseContext: msg.responseContext,
  }
}

const PREVIEW_MEDIA_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif', '.tif', '.tiff', '.heic', '.heif',
  '.mp4', '.webm', '.mov', '.m4v', '.ogv', '.ogg', '.mkv', '.avi',
])

function isPreviewImageOrVideoPath(path: string): boolean {
  return isImagePath(path) || PREVIEW_MEDIA_EXTENSIONS.has(extname(path).toLowerCase())
}

function escapesRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') ||
    isAbsolute(rel)
}

export async function resolveSessionMediaPath(
  sessionRoot: string,
  mediaPath: string,
): Promise<string | null> {
  if (!mediaPath || mediaPath.includes('\0') || isAbsolute(mediaPath)) return null

  const target = resolve(sessionRoot, mediaPath)
  if (target === sessionRoot || escapesRoot(sessionRoot, target)) return null

  try {
    const [realRoot, realTarget] = await Promise.all([
      realpath(sessionRoot),
      realpath(target),
    ])
    return realTarget !== realRoot && !escapesRoot(realRoot, realTarget)
      ? realTarget
      : null
  } catch (error) {
    if (isMissingMediaFile(error)) return null
    throw error
  }
}

/**
 * Web channel — HTTP commands with responses published through shared realtime.
 *
 * Endpoints:
 *  POST /api/chat/send     — admit a message and return its request ID
 *  POST /api/chat/message  — send message, wait for full response (sync REST)
 *  POST /api/chat/upload   — upload file/image, returns absolute private-session path
 *  GET  /api/chat/uploads/* — serve uploaded / outbound media files
 *  GET/HEAD /api/media — chatId for web workdir media, or an existing sessionId
 *    for private uploads only; chatId also supports absolute refs within its workdir.
 *    Both file routes support byte ranges and download=1.
 */
export class WebChannel extends AbstractChannel {
  readonly name = 'web'

  override getCapabilities(): ChannelCapabilities {
    return {
      conversation: 'web', format: 'markdown', codeBlocks: true, tables: true,
      outboundMedia: ['image', 'file', 'audio', 'video'], updates: 'stream',
      threads: 'none', decisions: 'native',
    }
  }
  private workspace: string
  private readonly resolveInputReferences?: (references: unknown) => string
  private readonly outputRoots: () => Promise<string[]>

  private referenceContext(value: unknown, retry = false): string {
    const refs = parseInputReferences(value)
    if (!refs.length) return ''
    if (retry) throw new TypeError('retry_references_not_allowed')
    if (!this.resolveInputReferences) throw new TypeError('references_unavailable')
    return this.resolveInputReferences(refs)
  }

  /** Pending sync REST requests keyed by requestId. */
  private syncPending = new Map<string, {
    resolve: (resp: { content: string; media?: string[] }) => void
    reject: (error: unknown) => void
    chunks: string[]
    media: string[]
    timer: ReturnType<typeof setTimeout>
  }>()

  private sessionManager?: SessionManager
  private readonly authorize: (request: Request) => boolean | Promise<boolean>
  private readonly clientDeviceName?: (request: Request) => string | undefined
  private readonly prepareSession?: (sessionId: string) => Promise<void>
  private readonly subscriptions: string[] = []

  constructor(
    bus: Bus,
    opts: {
      resolveInputReferences?: (references: unknown) => string
      allowFrom?: string[]
      workspace?: string
      sessionManager?: SessionManager
      /** Host authentication, never inferred from a Web address or body fields. */
      authorize?: (request: Request) => boolean | Promise<boolean>
      clientDeviceName?: (request: Request) => string | undefined
      /** Prepare durable host identity only after authentication, before routing. */
      prepareSession?: (sessionId: string) => Promise<void>
      realtime?: RealtimePublisher
      /** Main-only OS folder resolver; never supplied by an HTTP request. */
      durableMediaRoots?: () => Promise<string[]>
    },
  ) {
    super(bus, opts.allowFrom, true)
    this.resolveInputReferences = opts.resolveInputReferences
    this.workspace = opts.workspace ?? '.'
    this.outputRoots = opts.durableMediaRoots ?? durableMediaRoots
    this.sessionManager = opts.sessionManager
    this.authorize = opts.authorize ?? (() => false)
    this.clientDeviceName = opts.clientDeviceName
    this.prepareSession = opts.prepareSession

    this.acceptToolResults = true

    this.subscriptions.push(this.bus.on('message.outbound', this.bindCallback((msg) => {
      if (msg.channel !== 'web') return
      const sessionId = `web:${msg.chatId}`
      opts.realtime?.chat(sessionId, outboundPayload(msg, msg.sessionMessage ? this.sessionManager?.getSessionState(sessionId)?.segmentIndex : undefined), msg.replyTo)
      this.pushToSync(msg)
    })))
    this.subscriptions.push(this.bus.on('session.message.appended', this.bindCallback(({ sessionId, physicalSessionId, message }) => {
      if (!sessionId.startsWith('web:') || message.role !== 'user') return
      const first = typeof message.content === 'string' ? message.content
        : message.content?.[0]?.type === 'text' ? message.content[0].text : ''
      if (!first || !/^<event\s/.test(first)) return
      const segment = this.sessionManager?.getSessionState(sessionId)?.segmentIndex
      const payload = { event: 'session_message', physicalSessionId, message: displayMessage(withoutVideoState(message), segment) }
      opts.realtime?.chat(sessionId, payload)
    })))
    this.subscriptions.push(this.bus.on('session.turn.finished', this.bindCallback(fact => {
      if (!fact.sessionId.startsWith('web:')) return
      const payload: RealtimeTurnFinishedPayload = {
        event: 'turn_finished', done: true, status: fact.status, turnId: fact.turnId,
      }
      opts.realtime?.chat(fact.sessionId, payload, fact.inputId)
    })))
  }

  async start(app: Hono): Promise<void> {
    // This guard precedes body-derived Session/fork/config/upload operations. The
    // gateway also authenticates, but merely reaching a project route is no grant.
    for (const path of ['/api/chat/*', '/api/media']) app.use(path, async (c, next) => {
      if (!await this.authorize(c.req.raw)) return c.json({ error: 'unauthorized' }, 401)
      if (!this.isAllowed('web-user')) return c.json({ error: 'Sender is not authorized' }, 403)
      return next()
    })
    const hubChat = z.string().regex(/^chat-rt-hub-[0-9a-f]{64}$/)
    const openHub = z.object({ folderId: z.string().max(256).refine(validRealtimeId).optional(),
      model: z.string().trim().min(1).max(512).optional() }).strict()
    const dispatch = z.object({ chatId: hubChat, sessionId: z.string().max(512).refine(validRealtimeId).optional(),
      text: z.string().max(12_000).refine(s => !!s.trim() && !s.trimStart().startsWith('/') && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)) }).strict()
    const hub = async (c: Context, operation: (manager: SessionManager, guard: () => void) => Promise<object>) => {
      const manager = this.sessionManager
      if (!manager) return c.json({ error: 'sessions_unavailable' }, 503)
      const guard = this.connectionGuard()
      try {
        if (!await this.authorize(c.req.raw) || !this.isAllowed('web-user') || this.address('chat-rt-hub')) {
          throw new RealtimeAdmissionError(403)
        }
        guard()
        c.header('Cache-Control', 'no-store')
        return c.json(await operation(manager, guard))
      } catch (error) {
        if (error instanceof RealtimeAdmissionError) return c.json({ error: error.message }, error.status)
        if (error instanceof FolderError) return c.json({ error: error.code }, error.status)
        throw error
      }
    }
    app.post('/api/chat/realtime/open', async c => {
      const input = openHub.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.json({ error: 'invalid_realtime' }, 400)
      return hub(c, manager => manager.openRealtimeHub(input.data.folderId, input.data.model))
    })
    app.get('/api/chat/realtime/status', c => {
      const input = z.object({ chatId: hubChat }).strict().safeParse(c.req.query())
      if (!input.success) return c.json({ error: 'invalid_realtime' }, 400)
      return hub(c, manager => manager.realtimeHubStatus(`web:${input.data.chatId}`))
    })
    app.post('/api/chat/realtime/dispatch', async c => {
      const input = dispatch.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.json({ error: 'invalid_realtime' }, 400)
      const { chatId, text, sessionId } = input.data
      return hub(c, (manager, guard) => manager.dispatchRealtimeHub(`web:${chatId}`, text, sessionId, guard))
    })
    // Same authentication and fixed principal as chat/send; never accept a body userId.
    app.post('/api/chat/presence', async c => {
      const report = presenceReportSchema.safeParse(await c.req.json().catch(() => null))
      if (!report.success) return c.json({ error: 'Invalid presence report' }, 400)
      if (!this.sessionManager) return c.json({ error: 'Unavailable' }, 503)
      this.sessionManager.presence.reportFrom(c.req.raw, report.data, 'web:web-user')
      // Heartbeats need acknowledgement only, not a response stream/body.
      return c.body(null, 204)
    })
    for (const path of ['/api/chat/send', '/api/chat/message', '/api/chat/upload', '/api/chat/uploads/*', '/api/media']) {
      app.use(path, async (c, next) => {
        const ids: string[] = []
        if (c.req.method === 'GET' || c.req.method === 'HEAD') {
          const chatId = c.req.query('chatId')
          const sessionId = path === '/api/media' ? c.req.query('sessionId') : undefined
          if (path === '/api/media' && chatId !== undefined && sessionId !== undefined) {
            return c.json({ error: 'Specify either chatId or sessionId, not both' }, 400)
          }
          if (chatId) ids.push(`${this.name}:${chatId}`)
          if (sessionId) ids.push(sessionId)
        } else {
          let body: Record<string, unknown> | undefined
          try {
            if (path.endsWith('/upload')) {
              const fields = c.req.header('Content-Type') === 'application/octet-stream'
                ? new URL(c.req.url).searchParams : await c.req.formData()
              body = { chatId: fields.get('chatId'), parentSessionId: fields.get('parentSessionId') }
            } else {
              const value: unknown = await c.req.json()
              if (isConfigObject(value)) body = value
            }
          } catch { /* The route reports malformed input. */ }
          for (const key of ['chatId', 'parentChatId'] as const) {
            if (typeof body?.[key] === 'string') ids.push(`${this.name}:${body[key]}`)
          }
          if (typeof body?.parentSessionId === 'string') ids.push(body.parentSessionId)
        }
        try { for (const id of ids) this.sessionManager?.assertFolderAccess?.(id) }
        catch (error) {
          if (error instanceof FolderError) return c.json({ error: error.code, message: error.message }, error.status)
          throw error
        }
        return next()
      })
    }
    // ── POST /api/chat/upload — save file into private session data ──
    app.post('/api/chat/upload', async (c) => {
      try {
        const raw = c.req.header('Content-Type') === 'application/octet-stream'
        const formData = raw ? new URL(c.req.url).searchParams : await c.req.formData()
        const file = formData.get('file')
        const rawName = file instanceof File ? file.name || 'upload' : file
        const stream = file instanceof File ? file.stream() : raw ? c.req.raw.body : null
        const rawImage = raw && !!rawName && /\.(?:png|jpe?g|webp|gif)$/i.test(rawName)
        if (!rawName || !stream || (raw && !rawImage && !nativeMediaKind(rawName))) {
          return c.json({ error: 'Expected a multipart file or a supported image, audio or video stream.' }, 400)
        }

        const chatId = formData.get('chatId')
        if (typeof chatId !== 'string' || !chatId) {
          return c.json({
            error: 'Missing "chatId" field. Uploads are saved per session.',
          }, 400)
        }
        const sessionId = `${this.name}:${chatId}`
        const state = this.sessionManager?.getSessionState(sessionId)
        const parentSessionId = formData.get('parentSessionId')
        if (parentSessionId !== null && (typeof parentSessionId !== 'string' || !parentSessionId)) {
          return c.json({ error: 'Invalid parent session ID' }, 400)
        }
        const parent = !state && parentSessionId
          ? this.sessionManager?.getSessionState(parentSessionId)
          : undefined
        if (!state && parentSessionId && !parent) {
          return c.json({ error: 'Parent conversation not found' }, 404)
        }
        const workdir = resolveSessionLocations(
          this.workspace,
          state ?? parent ?? { sessionId },
          undefined,
          this.sessionManager?.workdirLookup,
        ).workdir
        if (!workdir.available) return c.json({ error: 'Upload unavailable' }, 409)
        let imageExtension: string | undefined
        const checkMedia = (raw || workdir.locality === 'remote') && !!nativeMediaKind(rawName)
        if (checkMedia && (file instanceof File ? file.size : Number(c.req.header('Content-Length'))) > MAX_PRIVATE_MEDIA_BYTES) {
          return c.json({ error: 'Audio or video exceeds 128 MiB.' }, 400)
        }
        if (!checkMedia && workdir.locality === 'remote' && file instanceof File) {
          try {
            const image = imageHeader(new Uint8Array(await file.slice(0, IMAGE_HEADER_BYTES).arrayBuffer()))
            if (!image.width || !image.height) throw new Error('Invalid image dimensions.')
            imageExtension = image.mime === 'image/jpeg' ? '.jpg' : `.${image.mime.slice(6)}`
          } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Unsupported remote media' }, 400)
          }
        }

        // Sanitize filename: keep only safe characters
        const originalExt = extname(rawName)
        const ext = imageExtension ?? originalExt.replace(/[^a-zA-Z0-9_.-]/g, '_')
        const baseName = rawName.slice(0, rawName.length - originalExt.length)
          .replace(/[^a-zA-Z0-9_\-.\u4e00-\u9fff]/g, '_').replace(/\.{2,}/g, '_')
        const safeName = `web_${randomUUID()}_${baseName}${ext}`
        const owner = state?.workspaceRoot ?? sessionId
        const root = sessionWorkspacePath(this.workspace, owner)
        const uploads = join(root, 'uploads')
        await mkdir(root, { recursive: true })
        if (!(await lstat(root)).isDirectory()) return c.json({ error: 'Upload unavailable' }, 409)
        await mkdir(uploads, { recursive: true })
        if (!(await lstat(uploads)).isDirectory()) return c.json({ error: 'Upload unavailable' }, 409)
        const body = checkMedia ? checkedMediaStream(rawName, stream) : stream
        const { path, size } = await streamToUploads(this.workspace, owner, safeName, body, {
          signal: c.req.raw.signal,
          beforeCommit: async (_size, tempPath) => {
            if (rawImage) {
              const mime = await uploadMime(tempPath).catch(() => null)
              if (mime !== `image/${ext.slice(1).toLowerCase().replace(/^jpg$/, 'jpeg')}`) {
                throw new MediaUploadError('Invalid image or mismatched image format.')
              }
            }
            if (!await this.authorize(c.req.raw)) throw new ChannelAdmissionError('Web authorization revoked', 403)
            this.sessionManager?.assertFolderAccess?.(sessionId)
            if (parentSessionId) this.sessionManager?.assertFolderAccess?.(parentSessionId)
          },
        })
        console.info(`[web] Uploaded file: ${path} (${size} bytes)`)
        return c.json({
          path: resolve(root, path),
          filename: rawName,
          size,
        })
      } catch (error) {
        if (error instanceof MediaUploadError) return c.json({ error: error.message }, 400)
        if (error instanceof ChannelAdmissionError || error instanceof FolderError) return c.json({ error: error.message }, error.status)
        console.error('[web] Upload failed')
        return c.json({ error: 'Upload failed' }, 500)
      }
    })

    // ── GET /api/chat/uploads/* — serve files from a session's uploads dir ──
    app.get('/api/chat/uploads/:filename{.+}', async (c) => {
      const filename = c.req.param('filename')
      if (!filename || filename.includes('..')) {
        return c.json({ error: 'Invalid filename' }, 400)
      }

      const chatId = c.req.query('chatId')
      const sessionId = chatId ? `${this.name}:${chatId}` : undefined
      const state = sessionId ? this.sessionManager?.getSessionState(sessionId) : null
      if (sessionId) {
        const { workdir } = resolveSessionLocations(
          this.workspace, state ?? { sessionId }, undefined,
          this.sessionManager?.workdirLookup,
        )
        if (!workdir.available) return c.json({ error: 'Media unavailable' }, 404)
        if (workdir.locality === 'remote') {
          const upload = await this.remoteUpload(sessionId, `uploads/${filename}`)
          if (!upload) return c.json({ error: 'Media unavailable' }, 404)
          return mediaFileResponse(upload, c.req.raw, c.req.query('download') === '1')
        }
      }
      const uploadsRoot = sessionId
        ? join(sessionWorkspacePath(this.workspace, state?.workspaceRoot ?? sessionId), 'uploads')
        : join(this.workspace, 'uploads')
      const filePath = await resolveSessionMediaPath(uploadsRoot, filename)
      if (!filePath) return c.json({ error: 'File not found' }, 404)
      return mediaFileResponse(filePath, c.req.raw, c.req.query('download') === '1')
    })

    // ── POST /api/chat/message — sync: send message, wait for full response ──
    app.post('/api/chat/message', async (c) => {
      const body = await c.req.json<{
        chatId?: string
        content: string
        senderId?: string
        media?: string[]
        references?: unknown
        timeoutMs?: number
      }>()

      if (!isConfigObject(body) || 'realtime' in body || 'realtimeDesktop' in body || 'realtimeTarget' in body
        || 'realtimeModel' in body || 'realtimeGuide' in body || ('delivery' in body && body.delivery === 'realtime') ||
        (body.chatId !== undefined && (typeof body.chatId !== 'string' || !body.chatId)) ||
        (body.content !== undefined && typeof body.content !== 'string') ||
        (body.media !== undefined && (!Array.isArray(body.media) || !body.media.every(item => typeof item === 'string'))) ||
        (body.timeoutMs !== undefined && (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs < 1 || body.timeoutMs > 600_000))) {
        return c.json({ error: 'invalid_request' }, 400)
      }
      let referenceContext: string
      try { referenceContext = this.referenceContext(body.references) }
      catch (error) { return c.json({ error: error instanceof Error ? error.message : 'invalid_references' }, 400) }
      if (!body.content && !referenceContext && (!body.media || body.media.length === 0)) {
        return c.json({ error: 'content or media is required' }, 400)
      }

      const chatId = body.chatId ?? 'web-default'
      if (isRealtimeHub(`web:${chatId}`)) return c.json({ error: 'realtime_only' }, 403)
      if (this.sessionManager?.getSessionState(`${this.name}:${chatId}`)?.teamParentSessionId) {
        return c.json({ error: TEAM_READ_ONLY }, 403)
      }
      const requestId = crypto.randomUUID()
      const timeoutMs = body.timeoutMs ?? 120_000

      try {
        await this.prepareSession?.(`${this.name}:${chatId}`)
        await this.validateRemoteMedia(`${this.name}:${chatId}`, body.media)
        if (!await this.authorize(c.req.raw)) throw new ChannelAdmissionError('Web authorization revoked', 403)
        const completed = new Promise<
          { content: string; media?: string[] }
        >(
          (resolve, reject) => {
            const timer = setTimeout(this.bindCallback(() => {
              this.syncPending.delete(requestId)
              reject(new DOMException('Response timeout', 'TimeoutError'))
            }), timeoutMs)

            this.syncPending.set(requestId, {
              resolve,
              reject,
              chunks: [],
              media: [],
              timer,
            })
          },
        )
        const [, response] = await Promise.all([
          this.handleIncoming(
            'web-user',
            chatId,
            (body.content ?? '') + referenceContext,
            requestId,
            { senderName: 'web-user', clientDeviceName: this.clientDeviceName?.(c.req.raw) },
            body.media,
          ),
          completed,
        ])

        return c.json({
          requestId,
          chatId,
          content: response.content,
          media: response.media?.length ? response.media : undefined,
        })
      } catch (err) {
        this.syncPending.get(requestId)?.reject(err)
        const message = err instanceof Error ? err.message : 'Internal error'
        const status = err instanceof DOMException && err.name === 'TimeoutError'
          ? 504
          : err instanceof ChannelAdmissionError ? err.status : 503
        return c.json({ error: message }, status)
      } finally {
        const pending = this.syncPending.get(requestId)
        if (pending) clearTimeout(pending.timer)
        this.syncPending.delete(requestId)
      }
    })

    // ── POST /api/chat/send — admit a message; output uses /api/live/ws ──
    app.post('/api/chat/send', async (c) => {
      let rawBody: unknown
      try {
        rawBody = await c.req.json()
      } catch {
        return c.json({ error: 'invalid_json' }, 400)
      }
      if (!isConfigObject(rawBody)) return c.json({ error: 'invalid_request' }, 400)
      // Older servers ignore unknown flags but reject unknown delivery values.
      // Require both so a mixed-version client never submits speech as General text.
      const desktop = 'realtimeDesktop' in rawBody || 'realtimeTarget' in rawBody || 'realtimeGuide' in rawBody
      const { realtimeTarget, realtimeGuide, realtimeModel } = rawBody
      const realtime = desktop || 'realtime' in rawBody || 'realtimeModel' in rawBody || rawBody.delivery === 'realtime'
      const hubTarget = typeof rawBody.chatId === 'string' && isRealtimeHub(`web:${rawBody.chatId}`)
      if (realtime && (hubTarget ? typeof realtimeModel !== 'string' || !realtimeModel.trim() || realtimeModel.length > 512
        : 'realtimeModel' in rawBody)) return c.json({ error: 'invalid_realtime' }, 400)
      if (desktop && (rawBody.realtimeDesktop !== true || !validRealtimeId(realtimeTarget)
        || ('realtimeGuide' in rawBody && !validRealtimeId(realtimeGuide)))) {
        return c.json({ error: 'invalid_realtime' }, 400)
      }
      if (realtime && (rawBody.realtime !== true || rawBody.delivery !== 'realtime'
        || typeof rawBody.content !== 'string' || !rawBody.content.trim()
        || rawBody.content.trimStart().startsWith('/') || typeof rawBody.chatId !== 'string' || !rawBody.chatId.trim()
        || (rawBody.stream !== undefined && rawBody.stream !== false)
        || (rawBody.senderId !== undefined && rawBody.senderId !== 'admin')
        || Object.keys(rawBody).some(key => !['chatId', 'content', 'senderId', 'stream', 'realtime', 'delivery',
          'realtimeDesktop', 'realtimeTarget', 'realtimeGuide', 'realtimeModel'].includes(key)))) {
        return c.json({ error: 'invalid_realtime' }, 400)
      }
      let configPatch: SessionConfigPatch | undefined
      try {
        if ('config' in rawBody) configPatch = parseSessionConfigPatch(rawBody.config, true)
      } catch (error) {
        if (!(error instanceof TypeError)) throw error
        return c.json({ error: error.message }, 400)
      }
      const {
        chatId,
        content,
        senderId,
        media,
        parentChatId,
        parentSessionId,
        forkAt,
        retry,
        stream,
        delivery,
      } = rawBody
      if (typeof chatId !== 'string' || !chatId ||
          (content !== undefined && typeof content !== 'string') ||
          (senderId !== undefined && typeof senderId !== 'string') ||
          (parentChatId !== undefined && typeof parentChatId !== 'string') ||
          (parentSessionId !== undefined && typeof parentSessionId !== 'string') ||
          (forkAt !== undefined && (typeof forkAt !== 'number' || !Number.isSafeInteger(forkAt) || forkAt < 0)) ||
          (retry !== undefined && typeof retry !== 'boolean') ||
          (stream !== undefined && typeof stream !== 'boolean') ||
          (!realtime && delivery !== undefined && (delivery !== 'queue' || retry === true)) ||
          (media !== undefined && (!Array.isArray(media) || !media.every(item => typeof item === 'string')))) {
        return c.json({ error: 'invalid_request' }, 400)
      }
      if ((!realtime && isRealtimeHub(`web:${chatId}`)) || parentChatId && isRealtimeHub(`web:${parentChatId}`)
        || parentSessionId && isRealtimeHub(parentSessionId)) return c.json({ error: 'realtime_only' }, 403)
      let referenceContext: string
      try { referenceContext = this.referenceContext(rawBody.references, retry === true) }
      catch (error) { return c.json({ error: error instanceof Error ? error.message : 'invalid_references' }, 400) }
      if (!content && !referenceContext && !retry && (!media || media.length === 0)) {
        return c.json({ error: 'chatId and content or media are required' }, 400)
      }
      if (stream === true) {
        return c.json({
          error: 'stream_retired',
          message: 'Subscribe to /api/live/ws and send without stream:true. No message was submitted.',
        }, 410)
      }

      const requestId = crypto.randomUUID()

      const sessionId = `${this.name}:${chatId}`
      const state = await this.sessionManager?.getSessionState(sessionId)
      // Reject before the optional config patch, preparation or media processing.
      if (state?.teamParentSessionId) return c.json({ error: TEAM_READ_ONLY }, 403)
      const copilotBackground = parseCopilotBackground(rawBody.copilotBackground)
      if (rawBody.copilotBackground !== undefined) {
        if (!copilotBackground || !content?.trim() || content.trimStart().startsWith('/') || retry || delivery
          || rawBody.references !== undefined || parentChatId || parentSessionId || forkAt !== undefined) {
          return c.json({ error: 'invalid_copilot_background' }, 400)
        }
        const { projectId, folderId, nodeId, workdirId } = copilotBackground
        if (!state || this.sessionManager?.projectId !== projectId || state.projectId !== projectId
          || state.folderId !== folderId || state.workdir?.nodeId !== nodeId || state.workdir.workdirId !== workdirId) {
          return c.json({ error: 'copilot_destination_mismatch' }, 403)
        }
        const { workdir } = resolveSessionLocations(this.workspace, state, undefined, this.sessionManager.workdirLookup)
        if (!workdir.available || workdir.locality !== 'remote') return c.json({ error: 'copilot_destination_unavailable' }, 403)
      }
      // Parent linkage must exist before admission.
      if (!state) {
        if (parentChatId) {
          await this.sessionManager?.buildSession(sessionId, {
            id: `${this.name}:${parentChatId}`,
            ...(forkAt != null ? { index: forkAt } : {}),
          }, { parentSessionId: null })
        } else if (parentSessionId) {
          await this.sessionManager?.buildSession(sessionId, {
            id: parentSessionId,
          }, { parentSessionId: null })
        }
      }

      if (configPatch) {
        if (!this.sessionManager) return c.json({ error: 'sessions_unavailable' }, 501)
        try {
          await this.sessionManager.applySessionConfigPatch(sessionId, configPatch, true)
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : 'config_update_failed' }, 500)
        }
      }

      try {
        // Never use lazy creation for realtime, including if deletion races admission.
        if (realtime) {
          const manager = this.sessionManager
          if (!manager || !realtimeDestination(state, sessionId, manager.projectId)
            || manager.isManagedConversation(sessionId)) throw new RealtimeAdmissionError(403)
          if (typeof realtimeTarget === 'string') manager.assertRealtimeDesktopTarget(sessionId, realtimeTarget)
          if (typeof realtimeGuide === 'string') {
            // A correction is scoped to a live turn, never a new input, queued message or ask reply.
            const connected = this.connectionGuard()
            if (!await this.authorize(c.req.raw) || !this.isAllowed('web-user') || this.address(chatId)) throw new RealtimeAdmissionError(403)
            connected()
            manager.guideRealtimeDesktop(sessionId, channelMessageInput({
              channel: this.name, chatId, senderId: 'web-user', admin: true, messageId: realtimeGuide,
              content: content ?? '', timestamp: new Date().toISOString(), realtime: true, realtimeDesktop: true,
              realtimeTarget: typeof realtimeTarget === 'string' ? realtimeTarget : undefined,
              realtimeModel: typeof realtimeModel === 'string' ? realtimeModel : undefined,
            }))
            return c.json({ requestId: realtimeGuide, chatId })
          }
          if (state?.sessionFollowUp?.dueAt || manager.isSessionBusy(sessionId)) throw new RealtimeAdmissionError(409)
        } else await this.prepareSession?.(sessionId)
        await this.validateRemoteMedia(sessionId, media)
        if (!await this.authorize(c.req.raw)) throw new ChannelAdmissionError('Web authorization revoked', 403)
        const receipt = await this.handleIncoming(
          'web-user',
          chatId,
          (content ?? '') + referenceContext,
          requestId,
          {
            senderName: 'web-user',
            ...(retry ? { retry: true } : { clientDeviceName: this.clientDeviceName?.(c.req.raw) }),
            ...(delivery === 'queue' ? { delivery } : {}),
            ...(realtime ? { realtime: true } : {}),
            ...(typeof realtimeModel === 'string' ? { realtimeModel } : {}),
            ...(typeof realtimeTarget === 'string' ? { realtimeDesktop: true, realtimeTarget } : {}),
            ...(copilotBackground ? { copilotBackground } : {}),
          },
          media,
        )
        return c.json({ requestId, chatId, ...(receipt.commandReceipt ? { commandReceipt: receipt.commandReceipt } : {}) })
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : 'Message admission failed' },
          err instanceof ChannelAdmissionError || err instanceof RealtimeAdmissionError ? err.status : 503,
        )
      }
    })

    app.get('/api/chat/events', (c) => c.json({
      error: 'stream_retired', message: 'Subscribe to chat topics through /api/live/ws.',
    }, 410))

    // ── GET /api/chat/session?chatId=<id> — retrieve session context + history ──
    // Compress only history reads, never realtime or media/range responses.
    // Hono negotiates Accept-Encoding, adds Vary and weakens compressed ETags;
    // snapshot revisions still validate the complete uncompressed representation.
    app.get('/api/chat/session', compress({ encoding: 'gzip' }), async (c) => {
      const chatId = c.req.query('chatId')
      if (!chatId) return c.json({ error: 'chatId is required' }, 400)

      try {
        const key = `${this.name}:${chatId}`
        if (this.sessionManager?.getSessionState(key)) {
          try { await this.sessionManager.assertHistoricalFolderAccess?.(key) }
          catch { return c.json({ error: 'History unavailable' }, 403) }
        }
        const result = await readConversationHistory(this.sessionManager!, this.name, chatId, new URL(c.req.url).searchParams)
        if (!result.data) return c.json({ error: result.error }, result.status)
        const { data, historyStart } = result
        const { segmentIndex } = data
        const body = JSON.stringify(data)
        // Validate the complete representation, not just message count: context,
        // decisions, command receipts and segment navigation can change alone.
        const etag = `"${createHash('sha256').update(body).digest('hex')}"`
        // Explicit memory-snapshot protocol works through no-store gateways and
        // cross-origin clients without exposing or adding custom HTTP headers.
        if (c.req.query('snapshot') !== undefined) {
          c.header('Cache-Control', 'no-store')
          const revision = etag.slice(1, -1)
          // Bind the history validator to its logical and physical identity, not
          // mutable context/tools/receipts. Hash the exact serialized prefix.
          const { history: messages } = data
          const snapshotIdentity = { chatId, segmentIndex, currentPhysicalId: data.currentPhysicalId, previousPhysicalId: data.previousPhysicalId }
          const identity = { ...snapshotIdentity, ...(historyStart !== undefined ? { historyStart } : {}) }
          const historyHash = (prefix: typeof messages, start = historyStart) => createHash('sha256').update(JSON.stringify({
            chatId, currentPhysicalId: data.currentPhysicalId, segmentIndex, historyStart: start, history: prefix,
          })).digest('hex')
          const historyRevision = historyHash(messages)
          // Four bounded validators; no client data or server snapshot retention.
          // Each hash includes identity, preventing reuse across segment rollover.
          const metadataVersions = {} as ChatMetadataVersions
          const metadataPatch: Record<string, unknown> = {}
          for (const field of chatMetadataFields) {
            const version = createHash('sha256').update(JSON.stringify({ identity: snapshotIdentity, field, value: data[field] })).digest('hex')
            metadataVersions[field] = version
            if (c.req.query(`${field}Revision`) !== version) metadataPatch[field] = data[field]
          }
          const countText = c.req.query('historyCount')
          const count = countText !== undefined && /^(0|[1-9]\d*)$/.test(countText) ? Number(countText) : NaN
          if (c.req.query('snapshot') === revision && (countText === undefined || count === data.history.length)) {
            return c.json({ revision, unchanged: true })
          }
          const baseHistoryRevision = c.req.query('historyRevision')
          const baseSnapshot = c.req.query('snapshot')
          if (baseSnapshot && /^[a-f0-9]{64}$/.test(baseSnapshot)
            && baseHistoryRevision && /^[a-f0-9]{64}$/.test(baseHistoryRevision)
            && Number.isSafeInteger(count) && count >= 0 && count <= messages.length) {
            // Recent reads pin the base position; only legacy reads scan for
            // small prepends. A rewritten middle block always forces a snapshot.
            const baseStart = historyStart !== undefined ? parseHistoryOffset(c.req.query('baseHistoryStart')) : undefined
            const leading = historyStart !== undefined && baseStart !== undefined ? baseStart - historyStart : 0
            const maxOffset = historyStart !== undefined ? Math.min(leading, HISTORY_DELTA_PREPEND_LIMIT, messages.length - count) : Math.min(16, messages.length - count)
            for (let offset = leading; offset >= 0 && offset <= maxOffset; offset++) {
              if (historyHash(messages.slice(offset, offset + count), baseStart ?? historyStart) !== baseHistoryRevision) continue
              return c.json({ revision, historyRevision, metadataVersions, delta: {
                baseRevision: baseSnapshot, baseHistoryRevision, baseCount: count,
                historyOffset: offset, leadingHistory: messages.slice(0, offset),
                history: messages.slice(offset + count), count: messages.length, identity, metadataPatch,
              } })
            }
          }
          return c.body(`{"revision":"${revision}","historyRevision":"${historyRevision}","metadataVersions":${JSON.stringify(metadataVersions)},"data":${body}}`, 200, { 'Content-Type': 'application/json; charset=UTF-8' })
        }
        c.header('ETag', etag)
        c.header('Cache-Control', 'private, no-cache')
        const validators = c.req.header('If-None-Match')?.split(',').map(value => value.trim().replace(/^W\//, ''))
        if (validators?.includes(etag) || validators?.includes('*')) return c.body(null, 304)
        return c.body(body, 200, { 'Content-Type': 'application/json; charset=UTF-8' })
      } catch (error) {
        console.error('[web] Failed to retrieve session:', error)
        return c.json({ error: 'Failed to retrieve session' }, 500)
      }
    })

    // Explicit logical session IDs expose private uploads, never the session workdir.
    app.get('/api/media', async (c) => {
      if (c.req.query('imageId') !== undefined) {
        if (!this.sessionManager) return c.json({ error: 'Media unavailable' }, 404)
        return historyImageResponse(this.sessionManager, this.workspace, c.req.raw, this.authorize)
      }
      const rawPath = c.req.query('path')
      if (!rawPath) return c.json({ error: 'path is required' }, 400)

      const chatId = c.req.query('chatId')
      const explicitSessionId = c.req.query('sessionId')
      if (!(explicitSessionId ?? chatId)) {
        return c.json({ error: 'chatId or sessionId is required' }, 400)
      }

      const sessionId = explicitSessionId ?? `${this.name}:${chatId}`
      const existingState = this.sessionManager?.getSessionState(sessionId)
      // SessionManager is Project-bound and validates loaded SNS identities against that Project.
      if (explicitSessionId !== undefined && existingState?.sessionId !== sessionId) {
        return c.json({ error: 'Session not found' }, 404)
      }
      const state = existingState ?? { sessionId }
      const locations = resolveSessionLocations(
        this.workspace,
        state,
        undefined,
        this.sessionManager?.workdirLookup,
      )
      const workdir = locations.workdir
      if (!workdir.available) return c.json({ error: 'Media unavailable' }, 404)
      // Generated previews belong to the session's Main uploads, not a similarly
      // named local folder or Child path. Never retry a miss against the workdir.
      if (workdir.locality !== 'layerfs' && rawPath.startsWith('uploads/native-video/')) {
        const preview = existingState?.sessionId === sessionId && await resolveNativeVideoPreview(locations.sessionDataDir, rawPath)
        if (!preview) return c.json({ error: 'Media unavailable' }, 404)
        return mediaFileResponse(preview, c.req.raw, c.req.query('download') === '1')
      }
      if (workdir.locality === 'remote') {
        const upload = await this.remoteUpload(sessionId, rawPath)
        if (upload) return mediaFileResponse(upload, c.req.raw, c.req.query('download') === '1')
        // Explicit session IDs remain Main-private-upload-only. Child paths are
        // opaque here: the registered executor enforces device-side containment.
        const av = nativeMediaKind(rawPath)
        const relativePath = rawPath.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
        if (explicitSessionId !== undefined || (!av && !isImagePath(rawPath)) ||
          (av && (relativePath.includes(':') || /^(?:\/|uploads\/)/i.test(relativePath))) ||
          /[\0\r\n]/.test(rawPath) || /^[a-z][a-z0-9+.-]*:/i.test(rawPath) && !/^[a-z]:[\\/]/i.test(rawPath) ||
          rawPath.replaceAll('\\', '/').split('/').includes('..')) {
          return c.json({ error: 'Media unavailable' }, 404)
        }
        const manager = this.sessionManager
        const access = manager?.workdirLookup?.(workdir.workdir, av ? COPY_READ : 'filesystem.read')
        if (!access || access.incompatible || access.node !== 'online' || !access.workdir?.online) {
          return c.json({ error: 'Media unavailable' }, 404)
        }
        if (!manager?.remoteExecutor) return c.json({ error: 'Remote media executor unavailable' }, 503)
        try {
          const target = {
            executor: manager.remoteExecutor, ...workdir.workdir,
            sessionId, turnId: randomUUID(), signal: c.req.raw.signal,
          }
          if (av) return await remoteMediaResponse(target, relativePath, c.req.raw, c.req.query('download') === '1')
          const remote = await executeRemoteFilesystemImage(target, rawPath)
          const url = remote.part.image_url.url
          const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
          const filename = rawPath.replaceAll('\\', '/').split('/').pop() || 'image'
          const encoded = encodeURIComponent(filename).replace(/[!'()*]/g,
            char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
          return new Response(c.req.method === 'HEAD' ? null : bytes, { headers: {
            'Content-Type': remote.mime,
            'Content-Length': String(bytes.length),
            'Content-Disposition': `${c.req.query('download') === '1' ? 'attachment' : 'inline'}; filename="${filename.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encoded}`,
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          } })
        } catch (error) {
          c.req.raw.signal.throwIfAborted()
          const status = error instanceof RemoteFilesystemError
            ? error.code === 'file-not-found' ? 404
              : ['path-denied', 'invalid-filesystem-args', 'file-type-denied', 'invalid-image'].includes(error.code) ? 400 : 503
            : 503
          return c.json({ error: 'Remote media unavailable' }, status)
        }
      }

      if (workdir.locality === 'layerfs') return c.json({ error: 'LayerFS media routes are not supported; no Main fallback' }, 404)
      const uploadsRoot = join(locations.sessionDataDir, 'uploads')
      const privateUpload = explicitSessionId !== undefined ||
        (isAbsolute(rawPath) && !escapesRoot(uploadsRoot, rawPath))
      const mediaRoot = privateUpload
        ? uploadsRoot
        : workdir.path
      if (privateUpload && !await resolveSessionMediaPath(locations.sessionDataDir, 'uploads')) {
        return c.json({ error: 'Media unavailable' }, 404)
      }
      const mediaPath = privateUpload
        ? relative(mediaRoot, isAbsolute(rawPath) ? rawPath : resolve(locations.sessionDataDir, rawPath))
        : isAbsolute(rawPath) ? relative(mediaRoot, rawPath) : rawPath
      let resolved = await resolveSessionMediaPath(mediaRoot, mediaPath)
      // Only a direct match against the conversation workdir can become a file
      // editor. Private uploads and history-authorized outputs below grant one
      // file, never its directory. File APIs independently authorize every read.
      if (resolved && explicitSessionId === undefined && existingState && c.req.method === 'HEAD' && c.req.query('canvas') === '1'
        && /\.html?$/i.test(mediaPath)) {
        const response = await mediaFileResponse(resolved, c.req.raw)
        const folderId = existingState.folderId
        const target = resolve(mediaRoot, mediaPath)
        const managed = workdir.path === locations.sessionDataDir
        const upload = !escapesRoot(uploadsRoot, target)
        // Only canonicalize uploads to relative media paths if they cannot
        // collide with an identically named file in another workdir.
        const source = managed ? (upload ? { attachment: true } : { sessionWorkspace: true })
          : !upload && folderId && workdir.workdir.workdirId === localFolderWorkdirRef(folderId).workdirId ? { folderId } : undefined
        if (source && response.ok) {
          const path = relative(workdir.path, target).split(sep).join('/')
          response.headers.set('X-Shadow-Canvas-File', encodeURIComponent(JSON.stringify({ path, ...source })))
          response.headers.set('Access-Control-Expose-Headers', 'X-Shadow-Canvas-File')
          response.headers.set('Cache-Control', 'no-store')
        }
        return response
      }
      if (!resolved && !privateUpload && !isAbsolute(rawPath)) {
        const candidate = resolve(locations.sessionDataDir, rawPath)
        if (!escapesRoot(uploadsRoot, candidate) && await resolveSessionMediaPath(locations.sessionDataDir, 'uploads')) {
          resolved = await resolveSessionMediaPath(uploadsRoot, relative(uploadsRoot, candidate))
        }
      }
      // A durable output is not a browsable folder grant. Only an exact assistant
      // attachment in this existing Project session's history can expose one file.
      // SNS and remote-workdir requests retain their existing private-upload policy.
      if (!resolved && explicitSessionId === undefined && isAbsolute(rawPath) && !rawPath.includes('\0')) {
        const outputs = await this.outputRoots()
        const allowedRoots = [...outputs, locations.sessionDataDir]
        if (isDurableMediaCandidate(rawPath, allowedRoots)) {
          if (!existingState || typeof this.sessionManager?.getHistory !== 'function') return c.json({ error: 'Media unavailable' }, 404)
          const { messages } = await this.sessionManager.getHistory(sessionId, { maxMessages: Number.MAX_SAFE_INTEGER })
          resolved = await resolveDurableMedia(rawPath, messages, allowedRoots)
          const segmentIndex = existingState.segmentIndex ?? 0
          for (let segment = segmentIndex - 1; !resolved && segment >= 0; segment--) {
            const { messages: prior } = await this.sessionManager.getHistory(sessionId, {
              physicalId: physicalSessionId(existingState, segment),
              maxMessages: Number.MAX_SAFE_INTEGER,
            })
            resolved = await resolveDurableMedia(rawPath, prior, allowedRoots)
          }
        } else if (outputs.length && isPreviewImageOrVideoPath(rawPath)) {
          // Legacy local previews are separate from durable attachments. A failed
          // history check is final, even for a previewable extension or an alias.
          try {
            const managed = dirname(locations.sessionDataDir)
            const target = await realpath(resolve(rawPath))
            const realManaged = await realpath(managed)
            if (escapesRoot(managed, rawPath) && escapesRoot(realManaged, target) &&
              !isDurableMediaCandidate(target, outputs)) resolved = target
          } catch {
            resolved = null
          }
        }
      }
      if (!resolved) return c.json({ error: 'Media unavailable' }, 404)

      if (c.req.query('reveal') === '1') {
        const key = process.env.SHADOW_DESKTOP_MEDIA_KEY
        return c.json({ proof: key ? signMediaReveal(resolved, key) : null }, 200, { 'Cache-Control': 'no-store' })
      }
      return mediaFileResponse(resolved, c.req.raw, c.req.query('download') === '1')
    })

    console.info(
      '[web] Web channel started — POST /api/chat/send, GET /api/chat/session, GET /api/media; realtime via /api/live/ws',
    )
  }

  /** Main-private uploads are independent of the opaque Child workdir. */
  private async remoteUpload(sessionId: string, path: string): Promise<string | null> {
    const state = this.sessionManager?.getSessionState(sessionId)
    const root = sessionWorkspacePath(this.workspace, state?.workspaceRoot ?? sessionId)
    const uploads = join(root, 'uploads')
    if (nativeMediaKind(path)) return sessionId.startsWith(`${this.name}:`) ? resolvePrivateMediaUpload(root, path) : null
    const candidate = isAbsolute(path) ? path : resolve(root, path)
    if (escapesRoot(uploads, candidate) || !isImagePath(candidate)) return null
    // Check both the uploads directory and the file against symlink escapes.
    if (!await resolveSessionMediaPath(root, 'uploads')) return null
    const resolved = await resolveSessionMediaPath(uploads, relative(uploads, candidate))
    if (!resolved) return null
    try { await uploadMime(resolved); return resolved } catch { return null }
  }

  private async validateRemoteMedia(sessionId: string, media?: string[]): Promise<void> {
    if (!media?.length) return
    const state = this.sessionManager?.getSessionState(sessionId)
    const { workdir } = resolveSessionLocations(this.workspace, state ?? { sessionId }, undefined, this.sessionManager?.workdirLookup)
    if (!workdir.available) throw new ChannelAdmissionError('Media unavailable', 403)
    if (workdir.locality !== 'remote') return
    for (const path of media) {
      if (!await this.remoteUpload(sessionId, path)) {
        throw new ChannelAdmissionError('Remote conversations accept only supported images, audio and video from this session’s Main uploads. Files are not transferred to the selected device.', 403)
      }
    }
  }

  async stop(): Promise<void> {
    this.setAccepting(false)
    for (const subscription of this.subscriptions.splice(0)) this.bus.off(subscription)
    for (const [id, p] of this.syncPending) {
      clearTimeout(p.timer)
      p.reject(new Error('Web channel stopped'))
      this.syncPending.delete(id)
    }
  }

  async send(_msg: OutboundMessage): Promise<string | null> {
    // The outbound subscription publishes to realtime and pending sync requests.
    return null
  }

  async update(
    _messageId: string,
    _chatId: string,
    _content: string,
    _media?: string[],
  ): Promise<void> {
    // Progressive updates use the same outbound subscription.
  }

  // ── Internal ──────────────────────────────────────────────────────

  private pushToSync(msg: OutboundMessage): void {
    const requestId = msg.replyTo
    if (!requestId) return

    const pending = this.syncPending.get(requestId)
    if (!pending) return

    if (msg.content) pending.chunks.push(msg.content)
    if (msg.media) pending.media.push(...msg.media)

    if (msg.done) {
      clearTimeout(pending.timer)
      this.syncPending.delete(requestId)
      pending.resolve({
        content: pending.chunks.join('\n'),
        media: pending.media.length ? pending.media : undefined,
      })
    }
  }
}
