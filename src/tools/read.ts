import { otioSubpath, readOtioIndex, otioPage } from './otio-file-vfs.ts'
import { layerfsRoute } from './layerfs-route.ts'
import { executionTargetContext, executionTargetParameters } from './execution-target.ts'
import { sessionWebFetch } from '../execution/network/session-proxy.ts'
import { projectStoragePath } from '../utils/data-paths.ts'
import { readOutputSpill } from '../utils/output-spill.ts'
import { RECOVERY_IMAGES, readRecoveryImages } from '../sessions/recovery-images.ts'
import { OUTPUT_PREVIEW_CHARS } from '../utils/output-preview.ts'
import { extname, isAbsolute, join, relative } from 'node:path'
import {
  mkdir,
  readdir,
  readFile,
  stat as nodeStat,
  writeFile,
} from 'node:fs/promises'
import { NodeHtmlMarkdown } from 'node-html-markdown'
import { SELF_EDIT_PATCH_ROUTE } from '../sessions/file-change-path.ts'
import type { ExecutionContext } from './context.ts'
import { resolveAgentPath } from '../utils/paths.ts'
import type { Tool, ToolParameters, ToolResult } from './tool.ts'
import { imageFromBytes, isImagePath, readImage } from '../utils/image-input.ts'
import { isVirtualPath, type VirtualFs } from '../vfs/virtual-fs.ts'
import { FILESYSTEM_READ_OPERATION } from '../execution/capability-filesystem.ts'
import { executeRemoteFilesystemImage, executeRemoteFilesystemMedia, executeRemoteFilesystemText } from '../execution/remote-filesystem-client.ts'
import { decodeNativeMedia, nativeMediaKind } from '../video/native-media.ts'
import { transientToolResult } from './tool.ts'
import { prepareNativeMedia, type NativeMedia } from '../providers/native-media.ts'
import { decodeReadText } from './read-text.ts'
import { isTextEncoding, textEncodings, type TextEncoding } from '../execution/filesystem/text-encoding.ts'
import { isSkillRootPath } from '../skills/paths.ts'

const MAX_SIZE_BYTES = 256 * 1024 // 256 KB
const MAX_TOKENS = 25_000
const URL_RE = /^https?:\/\//i

// ── Dedup cache ─────────────────────────────────────────────────────────────

interface ReadCacheEntry {
  mtime: number
  offset: number
  limit: number | undefined
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function displayPath(absPath: string, workspace: string): string {
  const rel = relative(workspace, absPath)
  return rel.startsWith('..') ? absPath : rel
}

/**
 * Read a file returning only the requested line range.
 * If no limit is given, caps at maxSizeBytes of raw content.
 */
async function readFileInRange(
  path: string,
  offset: number,
  limit: number | undefined,
  encoding: TextEncoding = 'auto',
  maxSizeBytes = MAX_SIZE_BYTES,
): Promise<{ lines: string[]; totalLines: number; clipped: boolean; encoding: string }> {
  const raw = await readFile(path)
  const truncated = raw.byteLength > maxSizeBytes && limit === undefined
  const decoded = decodeReadText(truncated ? raw.subarray(0, maxSizeBytes) : raw, encoding, truncated)
  const text = decoded.content

  const allLines = text.split('\n')
  const totalLines = allLines.length
  const start = Math.max(0, offset)
  const end = limit !== undefined ? start + limit : totalLines
  const clipped = (raw.byteLength > maxSizeBytes && limit === undefined) ||
    end < totalLines

  return { lines: allLines.slice(start, end), totalLines, clipped, encoding: decoded.encoding }
}

/**
 * Rough token count heuristic that varies by file extension.
 * Returns an approximate token count for the content.
 */
function roughTokenCountEstimation(content: string, ext: string): number {
  // Minified / data-heavy files have fewer "words" per character
  const dataExts = new Set(['.json', '.csv', '.tsv', '.xml', '.svg', '.lock'])
  const codeExts = new Set([
    '.ts',
    '.js',
    '.tsx',
    '.jsx',
    '.py',
    '.rs',
    '.go',
    '.c',
    '.cpp',
    '.h',
    '.java',
    '.cs',
    '.rb',
    '.php',
    '.swift',
    '.kt',
  ])
  const charsPerToken = dataExts.has(ext) ? 3 : codeExts.has(ext) ? 3.5 : 4 // prose / markdown / unknown
  return Math.ceil(content.length / charsPerToken)
}

/**
 * Validate that content doesn't exceed maxTokens.
 * Uses a fast rough estimate first, only throws if over limit.
 */
function validateContentTokens(
  content: string,
  ext: string,
  maxTokens = MAX_TOKENS,
): void {
  const estimate = roughTokenCountEstimation(content, ext)
  if (estimate <= maxTokens) return
  throw new MaxFileReadTokenExceededError(estimate, maxTokens)
}

export class MaxFileReadTokenExceededError extends Error {
  constructor(public actual: number, public max: number) {
    super(
      `File content (~${actual} tokens) exceeds maximum allowed tokens (${max}). ` +
        `Use offset and limit parameters to read specific portions of the file.`,
    )
    this.name = 'MaxFileReadTokenExceededError'
  }
}

/**
 * Format lines with line numbers in cat -n style.
 */
function formatWithLineNumbers(
  lines: string[],
  startLine: number,
): string {
  const width = String(startLine + lines.length).length
  return lines
    .map((line, i) => `${String(startLine + i + 1).padStart(width)}  ${line}`)
    .join('\n')
}

// ── URL fetch helpers ───────────────────────────────────────────────────────

const TEXT_CONTENT_TYPES = [
  'text/',
  'json',
  'xml',
  'javascript',
  'yaml',
  'svg',
]

function isTextContentType(contentType: string): boolean {
  return TEXT_CONTENT_TYPES.some((t) => contentType.includes(t))
}

function isHtmlContentType(contentType: string): boolean {
  return contentType.includes('text/html') || contentType.includes('xhtml')
}

const MIME_EXT_MAP: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
}

function guessExtension(contentType: string, url: string): string {
  for (const [mime, ext] of Object.entries(MIME_EXT_MAP)) {
    if (contentType.includes(mime)) return ext
  }
  try {
    const urlExt = new URL(url).pathname.split('.').pop()
    if (urlExt && urlExt.length <= 5 && /^[a-zA-Z0-9]+$/.test(urlExt)) {
      return urlExt
    }
  } catch { /* invalid URL */ }
  return 'bin'
}

// ── HTML → Markdown ─────────────────────────────────────────────────────────

const nhm = new NodeHtmlMarkdown({
  ignore: ['script', 'style', 'nav', 'footer', 'noscript', 'iframe'],
})

// ── ReadTool ────────────────────────────────────────────────────────────────

function checkImagePaging(args: Record<string, unknown>) {
  if (args.offset !== undefined || args.limit !== undefined || args.flag) {
    throw new Error('Images do not support line paging or flags. Read the image without offset, limit or flag.')
  }
}

function imageResult(path: string, image: Awaited<ReturnType<typeof readImage>>, notice = ''): ToolResult {
  return { content: [
    { type: 'text', text: `${notice}Image from ${JSON.stringify(path)} (${image.mime}, ${image.width} x ${image.height}).` },
    image.part,
  ] }
}

async function mediaResult(kind: 'audio' | 'video', path: string, args: Record<string, unknown>, context: ExecutionContext): Promise<ToolResult> {
  if (context.javascriptInvocation || context.scriptInvocation || context.toolCallName !== 'read' || !context.toolCallId) {
    throw new Error('Call read directly for audio and video; scripts cannot consume native media.')
  }
  if (!context.attachNativeMedia) throw new Error('Native audio and video require Copilot GPT-6.3 Astra.')
  if (['offset', 'limit', 'flag', 'encoding'].some(key => args[key] !== undefined)) {
    throw new Error('Audio and video do not support paging, flags or text encodings.')
  }
  const remote = context.remoteWorkdir
  const read: NativeMedia['read'] = (request, signal) => remote
    ? executeRemoteFilesystemMedia({ ...remote, sessionId: context.sessionId, turnId: context.messageId,
      signal: signal ?? context.signal }, path, request)
    : decodeNativeMedia(path, request, signal ?? context.signal)
  // Validate before publishing a successful tool result. Do not send decoded
  // content through hooks, logs, prompt capture or the JavaScript tool bridge.
  let actual = kind
  let revision: string | undefined
  const label = await context.attachNativeMedia(context.toolCallId, async () => {
    const source = await prepareNativeMedia(kind, read, context.signal)
    actual = source.kind
    revision = source.revision
    source.device = remote ? 'child' : 'main'
    return source
  })
  if (label) {
    const workspace = args.workspace ?? args.folder
    context.videoSources?.set(context.toolCallId, {
      id: label, revision, path: String(args.path), ...(typeof workspace === 'string' ? { workspace } : {}),
      ...(remote ? { device: 'child', nodeId: remote.nodeId, workdirId: remote.workdirId }
        : { device: 'main', cwd: String(args.path).startsWith('v:uploads/') ? undefined : context.cwd }),
    })
  }
  const title = `${actual === 'audio' ? 'Audio' : 'Video'} from ${JSON.stringify(args.path)}`
  return transientToolResult([{ type: 'text', text: `${title} attached for this inference.` }],
    actual === 'video' ? `${title} prepared for native inspection (video ID: ${label}).`
      : `${title} (native media not retained; read again to inspect).`)
}

export class ReadTool implements Tool<ToolResult> {
  private readCache = new Map<string, ReadCacheEntry>()
  readonly name = 'read'
  readonly javascriptBridge = 'filesystem'
  readonly readonly = (args: Record<string, unknown>) => !isSkillRootPath(args.path)
  readonly supportsLayerFSWorkdir = true
  readonly supportsRemoteWorkdir = true
  readonly description =
    'Read a file, list a directory, or fetch a URL. Auto-detects mode from the path. Local .otio/overview exposes read-only timeline, tracks, clips, media and diagnostics references; .otio itself stays raw text. ' +
    'Text supports offset/limit, including URLs and virtual text. Local session paths default to /overview, which includes bounded collaboration previews and links exact /c/<message>.<call> details via short physical references (legacy /calls/<id> paths still work); /full retains payloads. Line ranges match grep on that path; omit ranges for the last 200 lines. PNG, JPEG, GIF and WebP files on local or approved Child workspaces return visual content (max 5 MiB, 25 million pixels); no line paging. Read images directly, not through exec/scripts.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      ...executionTargetParameters,
      path: {
        type: 'string',
        description: 'File path, directory path, or URL (http/https)',
      },
      encoding: {
        type: 'string', enum: textEncodings.map(entry => entry.value),
        description: 'Local text files only. Default auto: BOM or strict UTF-8. Specify gb18030, shift_jis, etc. to retry legacy text; never rewrites files.',
      },
      offset: {
        type: 'number',
        description:
          '1-based starting line for files, URLs and virtual text. With flag "l": item index. With flag "c": UTF-16 character offset in a generated output spill.',
      },
      limit: {
        type: 'number',
        description: 'Number of lines (or items with flag "l") to read.',
      },
      flag: {
        type: 'string',
        description:
          'n = line numbers, r = raw URL text, l = list mode (paginate by items). Combine: "nl". c = character paging for generated session output references (v:output/) or legacy .tmp/ spills; use alone.',
      },
    },
    required: ['path'],
  }

  constructor(private workspace: string, private virtualFs?: VirtualFs,
    private observePage?: (sessionId: string, path: string, start: number, lines: readonly string[], clipped: boolean) => void,
    private observeLogPage?: (context: ExecutionContext, path: string, lines: readonly string[]) => void) {}

  private virtualPage(context: ExecutionContext, path: string, text: string, args: Record<string, unknown>, numbered: boolean) {
    return this.pageText(text, args, numbered, true, (start, lines, clipped) => {
      try {
        this.observePage?.(context.sessionId, path, start, lines, clipped)
        if (path.startsWith('v:memory/events/')) this.observeLogPage?.(context, path, lines)
      } catch { /* Telemetry cannot alter a read. */ }
    })
  }

  async execute(
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<ToolResult> {
    // Spills are host-owned session data, not paths on the selected workdir.
    if (args.flag === 'c') {
      if (args.workspace !== undefined || args.folder !== undefined || args.encoding !== undefined || context.javascriptInvocation) {
        throw new Error('Output spill reads use host storage; workspace, encoding and JavaScript bridge calls are not supported.')
      }
      for (const key of ['offset', 'limit']) {
        if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || Number(args[key]) < 1)) {
          throw new TypeError(`${key} must be a positive safe integer.`)
        }
      }
      return readOutputSpill(this.workspace, context.sessionId, String(args.path), Number(args.offset ?? 1), Number(args.limit ?? OUTPUT_PREVIEW_CHARS), context.signal)
    }
    context = await executionTargetContext(args, context, 'filesystem.read')
    const raw = String(args.path)
    const saved = context.reopeningVideo
    if (saved) {
      const upload = raw.startsWith('v:uploads/')
      const remote = context.remoteWorkdir
      const sameTarget = upload ? saved.device === 'main' && !saved.workspace
        : remote ? saved.device === 'child' && saved.nodeId === remote.nodeId && saved.workdirId === remote.workdirId
        : saved.device === 'main' && !context.layerfsWorkdir && saved.cwd === context.cwd
      if (!sameTarget || raw !== saved.path || nativeMediaKind(raw) !== 'video' ||
          !upload && (isVirtualPath(raw) || URL_RE.test(raw))) throw new Error('Video source no longer matches this read target.')
    }
    if (raw.startsWith('v:uploads/')) {
      const name = raw.slice('v:uploads/'.length)
      const kind = nativeMediaKind(name)
      if (!kind || /[\\/]/.test(name) || args.workspace !== undefined || args.folder !== undefined ||
          context.scriptInvocation || context.javascriptInvocation || !context.resolveMediaUpload) {
        throw new Error('Use direct read for a private Web audio/video upload, without a workspace selector.')
      }
      const path = await context.resolveMediaUpload(name)
      if (!path) throw new Error('Private media upload not available.')
      return mediaResult(kind, path, args, { ...context, remoteWorkdir: undefined, layerfsWorkdir: undefined })
    }
    const otio = otioSubpath(raw)
    if (otio && (context.remoteWorkdir || context.layerfsWorkdir)) throw new Error('OTIO derived reads are not supported on Child/LayerFS yet. No Main filesystem fallback is allowed; read the source .otio instead.')
    if (!isVirtualPath(raw)) {
      const layerResult = await layerfsRoute('read', args, context, this.workspace)
      if (layerResult !== undefined) return layerResult
    }
    if (args.encoding !== undefined && !isTextEncoding(args.encoding)) throw new TypeError('Unsupported read encoding.')
    const encoding: TextEncoding = isTextEncoding(args.encoding) ? args.encoding : 'auto'
    if (args.encoding !== undefined && (URL_RE.test(raw) || isVirtualPath(raw))) throw new Error('read encoding is supported only for local filesystem text files, not URLs or virtual paths.')
    const flags = typeof args.flag === 'string' ? args.flag : ''
    const showLineNumbers = flags.includes('n')
    const rawFormat = flags.includes('r')
    const listMode = flags.includes('l')
    for (const key of ['offset', 'limit']) {
      if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || Number(args[key]) < 1)) {
        throw new TypeError(`${key} must be a positive safe integer.`)
      }
    }

    // Recovery snapshots belong to this logical session, independent of its workdir.
    if (raw.startsWith(RECOVERY_IMAGES)) {
      if (context.javascriptInvocation || listMode) throw new Error('Use read directly for recovery image references.')
      const result = await readRecoveryImages(this.workspace, context.sessionId, raw, context.signal)
      if (typeof result === 'string') return this.pageText(result, args, showLineNumbers, true)
      checkImagePaging(args)
      return imageResult(raw, result)
    }

    // ── Virtual filesystem ──
    if (this.virtualFs) {
      const rel = isVirtualPath(raw) || !isAbsolute(raw) || context.remoteWorkdir
        ? raw : relative(this.workspace, raw)
      // Only check virtual mounts for paths that don't escape the workspace
      if (!rel.startsWith('..')) {
        // Match the same workspace-relative spelling and slash aliases as VirtualFs.parse.
        // Wrap before hooks, spill handling or page telemetry can see any evidence.
        const audit = /^\/*v:learning(?:\/|$)/i.test(rel.replace(/\\/g, '/'))
        if (audit && context.recoveringToolCall) throw new Error('Learning audit reads cannot be replayed. Request a fresh read.')
        const virtualText = (text: string) => audit
          ? transientToolResult([{ type: 'text', text }], 'v:learning audit read; evidence omitted. Read again if needed.')
          : text
        if (listMode && isVirtualPath(rel)) {
          const directory = await this.virtualFs.directory(rel, context)
          if (directory) {
            if (args.encoding !== undefined) throw new Error('read encoding is not supported for virtual paths.')
            const offset = args.offset === undefined ? 0 : Number(args.offset) - 1
            const limit = args.limit === undefined ? directory.items.length : Number(args.limit)
            const items = directory.items.slice(offset, offset + limit)
            const end = offset + items.length
            const range = items.length ? `${offset + 1}–${end}` : '0'
            let page = `${this.virtualFs.notice(rel)}${directory.header}\n[items ${range} of ${directory.items.length}]\n${items.length ? items.join('\n') : '(none)'}`
            if (end < directory.items.length) page += `\n\n[${directory.items.length - end} more item(s) — use offset=${end + 1} to continue]`
            validateContentTokens(page, '.txt')
            return virtualText(page)
          }
        }
        const isEditPatch = rel.replace(/\\/g, '/').startsWith(`v:sessions/${SELF_EDIT_PATCH_ROUTE}`)
        if (isEditPatch && listMode) throw new Error('Session edit patches use line paging, not list mode.')
        if (!isEditPatch && !listMode && /^v:sessions\/(?!remote:)[^?]+$/.test(rel.replace(/\\/g, '/')) && !rel.endsWith('/brief')) {
          const entries = await this.virtualFs.list(rel, context)
          const entry = entries?.find(entry => entry.path === rel.replace(/\\/g, '/'))
          if (!entry) throw new Error('Session search view not found. Use the returned session reference; use read.offset/read.limit for line paging.')
          const pageArgs = args.offset === undefined && args.limit === undefined
            ? { ...args, offset: Math.max(1, entry.content.split('\n').length - 199), limit: 200 }
            : args.limit === undefined ? { ...args, limit: 200 } : args
          const page = this.virtualPage(context, rel, entry.content, pageArgs, showLineNumbers)
          if (args.offset === undefined && args.limit === undefined && Number(pageArgs.offset) > 1) {
            return `[recent lines ${pageArgs.offset}–${entry.content.split('\n').length}; use offset=1 and limit to read earlier lines]\n\n${page}`
          }
          return page
        }
        const result = this.virtualFs.resolveContent(rel, context, { offset: args.offset as number | undefined })
        if (result != null) {
          if (args.encoding !== undefined) throw new Error('read encoding is not supported for virtual paths.')
          const content = await result
          const notice = this.virtualFs.notice(rel)
          if (typeof content !== 'string') {
            if (audit) throw new Error('Learning audit reads support text only.')
            checkImagePaging(args)
            return imageResult(rel, imageFromBytes(content.image, content.mime), notice)
          }
          if (listMode) {
            const page = this.applyListPaging(content, args)
            validateContentTokens(page, '.txt')
            return virtualText(notice + page)
          }
          if (audit) return virtualText(notice + this.pageText(content, args, showLineNumbers, true))
          return notice + this.virtualPage(context, rel, content, /^v:sessions\/(?!remote:)/.test(rel) && args.limit === undefined ? { ...args, limit: 200 } : args, showLineNumbers)
        }
      }
    }

    if (isVirtualPath(raw)) throw new Error('Virtual filesystem read is not configured.')

    // ── URL fetch ──
    if (URL_RE.test(raw)) return await this.fetchUrl(raw, rawFormat, args, context)

    if (context.remoteWorkdir) {
      if (args.encoding !== undefined) throw new Error('Remote read encoding is not supported by this executor. No Main filesystem fallback is allowed.')
      const kind = nativeMediaKind(raw)
      if (kind) return mediaResult(kind, raw, args, context)
      if (isImagePath(raw)) {
        if (context.javascriptInvocation) throw new Error('JavaScript read accepts text only. Call read directly for images.')
        checkImagePaging(args)
        const image = await executeRemoteFilesystemImage({
          ...context.remoteWorkdir,
          sessionId: context.sessionId,
          turnId: context.messageId,
          signal: context.signal,
        }, raw)
        return imageResult(raw, image)
      }
      return await this.readRemoteFile(
        raw,
        args,
        context,
        showLineNumbers,
      )
    }

    if (otio) {
      if (listMode) throw new Error('OTIO views use line paging, not list mode.')
      if (args.encoding !== undefined) throw new Error('OTIO derived views require UTF-8 source and do not accept encoding overrides.')
      const index = await readOtioIndex(this.resolve(otio.source, context), otio.source, context.signal)
      return otioPage(index, `${otio.source}/${otio.view}`, Number(args.offset ?? 1) - 1, Number(args.limit ?? 200), showLineNumbers)
    }

    // ── File or directory ──
    const resolved = this.resolve(raw, context)
    const stat = await nodeStat(resolved)
    if (args.encoding !== undefined && (stat.isDirectory() || isImagePath(resolved))) throw new Error('read encoding requires a local text file, not a directory or image.')
    if (stat.isDirectory()) return this.pageText(await this.listDir(resolved), args, showLineNumbers)
    if (!stat.isFile()) throw new Error('Read requires a regular file or directory.')
    const kind = nativeMediaKind(resolved)
    if (kind) return mediaResult(kind, resolved, args, context)
    if (isImagePath(resolved)) {
      checkImagePaging(args)
      return imageResult(resolved, await readImage(resolved, context.signal))
    }

    // ── Dedup check: same file + same range + unchanged mtime? ──
    const offset = typeof args.offset === 'number'
      ? Math.max(0, args.offset - 1) // convert 1-based to 0-based
      : 0
    const limit = typeof args.limit === 'number'
      ? Math.max(1, args.limit)
      : undefined
    const mtime = stat.mtime?.getTime() ?? 0
    const sessionId = context.physicalSessionId
    const cacheKey = `${sessionId}\0${resolved}\0${encoding}`
    const cached = this.readCache.get(cacheKey)
    if (
      !context.javascriptInvocation && cached &&
      cached.mtime === mtime &&
      cached.offset === offset &&
      cached.limit === limit
    ) {
      return '[file unchanged, content already in context]'
    }

    // ── Read file in range ──
    const { lines, totalLines, clipped, encoding: decodedEncoding } = await readFileInRange(
      resolved,
      offset,
      limit,
      encoding,
    )

    const content = lines.join('\n')
    const ext = extname(resolved).toLowerCase()

    // ── Token validation ──
    validateContentTokens(content, ext)

    // ── Cache this read ──
    if (!context.javascriptInvocation) this.readCache.set(cacheKey, { mtime, offset, limit })

    // ── Format output ──
    let result = showLineNumbers
      ? formatWithLineNumbers(lines, offset)
      : lines.join('\n')

    if (clipped) {
      const nextOffset = offset + lines.length + 1 // back to 1-based
      result += `\n\n[truncated: showing lines ${offset + 1}–${
        offset + lines.length
      } of ${totalLines} — use offset=${nextOffset} to read more]`
    }

    if (decodedEncoding !== 'utf-8') result = `[encoding: ${decodedEncoding}]\n` + result
    return result
  }

  getChatTextDisplay(args: Record<string, unknown>): string {
    const raw = String(args.path)
    if (URL_RE.test(raw)) return `🌐 ${raw}`
    const resolved = this.resolve(raw)
    const offset = typeof args.offset === 'number' && args.offset > 0
      ? `:${args.offset}`
      : ''
    const limit = typeof args.limit === 'number' ? `+${args.limit}` : ''
    return `📄 ${displayPath(resolved, this.workspace)}${offset}${limit}`
  }

  private resolve(p: string, context?: ExecutionContext): string {
    return resolveAgentPath(this.workspace, context?.cwd ?? this.workspace, p)
  }

  private async readRemoteFile(
    path: string,
    args: Record<string, unknown>,
    context: ExecutionContext,
    showLineNumbers: boolean,
  ): Promise<string> {
    const remote = context.remoteWorkdir
    if (!remote) throw new Error('Remote workdir is unavailable')
    const output = await executeRemoteFilesystemText(
      {
        ...remote,
        sessionId: context.sessionId,
        turnId: context.messageId,
        signal: context.signal,
      },
      FILESYSTEM_READ_OPERATION,
      { path },
    )
    const allLines = output.split('\n')
    const offset = typeof args.offset === 'number'
      ? Math.max(0, args.offset - 1)
      : 0
    const limit = typeof args.limit === 'number'
      ? Math.max(1, args.limit)
      : undefined
    const end = limit === undefined ? allLines.length : offset + limit
    const lines = allLines.slice(offset, end)
    const content = lines.join('\n')
    validateContentTokens(content, extname(path).toLowerCase())
    let result = showLineNumbers
      ? formatWithLineNumbers(lines, offset)
      : content
    if (end < allLines.length) {
      const nextOffset = offset + lines.length + 1
      result += `\n\n[truncated: showing lines ${offset + 1}–${
        offset + lines.length
      } of ${allLines.length} — use offset=${nextOffset} to read more]`
    }
    return result
  }

  /**
   * Apply list-mode paging: split content by blank-line-separated items,
   * then apply offset/limit by item count.
   */
  private applyListPaging(
    content: string,
    args: Record<string, unknown>,
  ): string {
    // Split by double newline (blank-line-separated blocks) or single newline for simple lists
    const lines = content.split('\n')
    // Detect list items: lines starting with "- " or numbered items, or blank-line-separated blocks
    const items: string[] = []
    let current: string[] = []
    for (const line of lines) {
      if (line.trim() === '' && current.length > 0) {
        items.push(current.join('\n'))
        current = []
      } else if (current.length > 0) {
        current.push(line)
      } else if (line.trim()) {
        current.push(line)
      }
    }
    if (current.length > 0) items.push(current.join('\n'))

    const total = items.length
    const offset = typeof args.offset === 'number'
      ? Math.max(0, args.offset - 1)
      : 0
    const limit = typeof args.limit === 'number'
      ? Math.max(1, args.limit)
      : total
    const sliced = items.slice(offset, offset + limit)
    const end = offset + sliced.length

    let result = sliced.join('\n\n')
    if (end < total) {
      result += `\n\n[${total - end} more item(s) — use offset=${
        end + 1
      } to continue]`
    }
    return result
  }

  private async listDir(dirPath: string): Promise<string> {
    const entries: string[] = []
    for (const entry of await readdir(dirPath, { withFileTypes: true })) {
      entries.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
    }
    return entries.join('\n')
  }

  private async fetchUrl(
    url: string,
    rawFormat: boolean,
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<string> {
    const signal = context.signal
    const res = await sessionWebFetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    }, context)
    if (!res.ok) return `Error: HTTP ${res.status}`

    const contentType = res.headers.get('content-type') ??
      'application/octet-stream'

    if (!isTextContentType(contentType)) {
      const bytes = new Uint8Array(await res.arrayBuffer())
      const ext = guessExtension(contentType, url)
      const filename = `web-fetch-${Date.now()}.${ext}`
      const tmpDir = projectStoragePath(this.workspace, '.tmp')
      try {
        await mkdir(tmpDir, { recursive: true })
      } catch { /* exists */ }
      const filePath = join(tmpDir, filename)
      await writeFile(filePath, bytes)

      return [
        `Downloaded non-text content from: ${url}`,
        `Content-Type: ${contentType}`,
        `Size: ${bytes.length} bytes`,
        `Saved to: .tmp/${filename}`,
        '',
        'Read PNG, JPEG, GIF or WebP images directly. Other binary formats require a format-specific tool.',
      ].join('\n')
    }

    const text = await res.text()
    const format = rawFormat ? 'raw' : 'markdown'

    let content: string
    if (format === 'markdown' && isHtmlContentType(contentType)) {
      content = nhm.translate(text)
    } else {
      content = text
    }
    if (String(args.flag ?? '').includes('l')) {
      const page = this.applyListPaging(content, args)
      validateContentTokens(page, '.txt')
      return page
    }
    if (args.offset !== undefined || args.limit !== undefined || String(args.flag ?? '').includes('n')) {
      return this.pageText(content, args, String(args.flag ?? '').includes('n'))
    }

    // Enforce token limit — if the fetched content is too large, write it to
    // a temp file and return the path so the agent can page through it with
    // offset/limit instead of blowing up the context window.
    const tokenEstimate = roughTokenCountEstimation(content, '.md')
    if (tokenEstimate > MAX_TOKENS) {
      const filename = `web-fetch-${Date.now()}.md`
      const tmpDir = projectStoragePath(this.workspace, '.tmp')
      try {
        await mkdir(tmpDir, { recursive: true })
      } catch { /* exists */ }
      const filePath = join(tmpDir, filename)
      await writeFile(filePath, content)

      const preview = content.slice(0, 2000)
      return [
        `Fetched ${url} (~${tokenEstimate} tokens, exceeds inline limit of ${MAX_TOKENS}).`,
        `Full content saved to: .tmp/${filename}`,
        `Use \`read(path=".tmp/${filename}", offset=1, limit=200)\` to page through it.`,
        '',
        '--- Preview (first ~2000 chars) ---',
        preview,
        '[...]',
      ].join('\n')
    }

    return content
  }

  private pageText(content: string, args: Record<string, unknown>, numbered: boolean, boundedVirtual = false,
    observe?: (start: number, lines: readonly string[], clipped: boolean) => void): string {
    if (!boundedVirtual && args.offset === undefined && args.limit === undefined && !numbered) {
      validateContentTokens(content, '.txt')
      return content
    }
    const lines = content.split('\n')
    const start = args.offset === undefined ? 0 : Number(args.offset) - 1
    const page = lines.slice(start, args.limit === undefined ? undefined : start + Number(args.limit))
    let result = numbered ? formatWithLineNumbers(page, start) : page.join('\n')
    if (boundedVirtual && roughTokenCountEstimation(result, '.txt') > MAX_TOKENS) {
      // Leave room for metadata; coordinates refer to the unchanged source view.
      let end = (MAX_TOKENS - 512) * 4
      if (/[\uD800-\uDBFF]/.test(result[end - 1] ?? '')) end--
      if (result[end] === '\n') end++
      const prefix = result.slice(0, end)
      const complete = prefix.split('\n').length - 1
      observe?.(start, page.slice(0, complete), true)
      if (prefix.endsWith('\n')) {
        return prefix + `\n[truncated: token budget; showing complete lines ${start + 1}-${start + complete} of ${lines.length}; use offset=${start + complete + 1} to continue]`
      }
      const line = start + complete + 1
      return prefix + `\n\n[truncated: token budget; ${complete} complete line(s) starting at ${start + 1}; line ${line} incomplete (prefix only), of ${lines.length} total lines. No later lines shown. Line-only offset/limit cannot retrieve this line's omitted remainder; offset=${line} restarts the same line. Inspect the source detail/attachment referenced in this view for the full payload, if available. Later lines may be read with offset=${line + 1}, but that skips the unread remainder of line ${line}.]`
    }
    validateContentTokens(result, '.txt')
    observe?.(start, page, false)
    if (start + page.length < lines.length) result += `\n\n[truncated: showing lines ${start + 1}-${start + page.length} of ${lines.length}; use offset=${start + page.length + 1} to continue]`
    return result
  }

  /** Remove all cached read entries for a given session. Call on sleep/stop. */
  clearSession(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const key of this.readCache.keys()) {
      if (key.startsWith(prefix)) this.readCache.delete(key)
    }
  }
}
