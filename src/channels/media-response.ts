import { COPY_CHUNK, COPY_READ } from '../execution/filesystem-copy.ts'
import { executeRemoteFilesystemText, type RemoteFilesystemTarget } from '../execution/remote-filesystem-client.ts'
import { downloadVersion } from '../execution/filesystem/download-version.ts'
import { byteRange } from '../execution/filesystem/byte-range.ts'
import { open } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { Readable } from 'node:stream'

const mimeTypes: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg',
  '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.wma': 'audio/x-ms-wma',
  '.mka': 'audio/x-matroska', '.weba': 'audio/webm', '.amr': 'audio/amr',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv',
  '.json': 'application/json', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function isMissingMediaFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function disposition(path: string, download: boolean): string {
  const filename = basename(path).replace(/[\u0000-\u001f\u007f]/g, '_')
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${download ? 'attachment' : 'inline'}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

function mediaPlan(path: string, request: Request, download: boolean, size: number, etag?: string) {
  const headers = new Headers({
    'Content-Type': mimeTypes[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'Content-Disposition': disposition(path, download),
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  })
  if (download) headers.set('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, ETag, Content-Encoding, Content-Disposition')
  if (etag) headers.set('ETag', etag)
  const ifRange = request.headers.get('If-Range')
  const range = request.method === 'GET' && (ifRange === null || ifRange === etag)
    ? byteRange(request.headers.get('Range'), size) : undefined
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${size}`)
    headers.set('Content-Length', '0')
    return { response: new Response(null, { status: 416, headers }) }
  }
  const length = range ? range.end - range.start + 1 : size
  headers.set('Content-Length', String(length))
  if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
  const status = range ? 206 : 200
  if (request.method === 'HEAD' || length === 0) return { response: new Response(null, { status, headers }) }
  return { range, status, headers }
}

/** Stream an already-authorized file; callers must enforce path containment first. */
export async function mediaFileResponse(
  path: string,
  request: Request,
  download = false,
): Promise<Response> {
  request.signal.throwIfAborted()
  let file
  try {
    file = await open(path, 'r')
  } catch (error) {
    if (isMissingMediaFile(error)) return new Response(null, { status: 404 })
    throw error
  }
  let streaming = false
  try {
    const info = await file.stat({ bigint: true })
    if (!info.isFile()) return new Response(null, { status: 404 })
    request.signal.throwIfAborted()
    const size = Number(info.size)
    const version = download ? await downloadVersion(file, info, request.signal) : undefined
    const plan = mediaPlan(path, request, download, size, version?.etag)
    if (plan.response) return plan.response
    const { range, status, headers } = plan
    if (version?.snapshot) {
      const bytes = version.snapshot.subarray(range?.start ?? 0, range ? range.end + 1 : size)
      return new Response(bytes, { status, headers })
    }
    const stream = file.createReadStream({
      start: range?.start ?? 0, end: range?.end ?? size - 1,
      signal: request.signal, autoClose: true,
    })
    const body = Readable.toWeb(stream, {
      strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength },
    }) as ReadableStream<Uint8Array>
    streaming = true
    return new Response(body, { status, headers })
  } finally {
    if (!streaming) await file.close()
  }
}

/** Pull bounded chunks from the registered Child, never a Main display path. */
export async function remoteMediaResponse(target: RemoteFilesystemTarget, path: string, request: Request, download: boolean): Promise<Response> {
  const abort = new AbortController()
  const source = { ...target, signal: AbortSignal.any([target.signal, abort.signal]) }
  const { size } = JSON.parse(await executeRemoteFilesystemText(source, COPY_READ, { action: 'stat', path }, 128))
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid remote media size')
  const plan = mediaPlan(path, request, download, size)
  if (plan.response) return plan.response
  const { range, status, headers } = plan
  headers.set('Cache-Control', 'no-store')
  let offset = range?.start ?? 0
  const end = range?.end ?? size - 1
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      source.signal.throwIfAborted()
      const output = await executeRemoteFilesystemText(source, COPY_READ, { action: 'chunk', path, offset }, COPY_CHUNK * 2)
      source.signal.throwIfAborted()
      const { data } = JSON.parse(output)
      const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : undefined
      if (!bytes?.length || bytes.length > COPY_CHUNK || bytes.toString('base64') !== data) throw new Error('Invalid remote media chunk')
      const chunk = bytes.subarray(0, end - offset + 1)
      controller.enqueue(chunk)
      offset += chunk.length
      if (offset > end) controller.close()
    },
    cancel() { abort.abort() },
  })
  return new Response(body, { status, headers })
}
