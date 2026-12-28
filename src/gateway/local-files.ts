import { extname } from 'node:path'
import type { Context } from 'hono'
import { filePreviewLimit, type LocalFileOperation } from '../execution/filesystem/contracts.ts'
import { FileReadError, localFiles } from '../execution/filesystem/local-files.ts'
import { isTextEncoding } from '../execution/filesystem/text-encoding.ts'

export const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.avif': 'image/avif', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.map': 'application/json', '.xml': 'application/xml',
  '.wasm': 'application/wasm', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
}

export function staticFilePath(c: Context): string | null {
  const pathname = new URL(c.req.url).pathname
  const marker = '/static/'
  const index = pathname.indexOf(marker)
  try {
    return decodeURIComponent(index >= 0 ? pathname.slice(index + marker.length) : '')
  } catch {
    return null
  }
}

function mime(target: string): string {
  return MIME_BY_EXT[extname(target).toLowerCase()] ?? 'application/octet-stream'
}

function seekable(contentType: string): boolean {
  return contentType.startsWith('video/') || contentType.startsWith('audio/')
}

/** Shared Main-local serving; callers must authorize and resolve the owning root. */
export async function serveLocalFiles(
  c: Context,
  base: string,
  identity: { key: string } | { folderId: string },
  operation: LocalFileOperation,
  path: string,
  maxBytes = filePreviewLimit(c.req.query('maxBytes')),
  scope?: 'home',
): Promise<Response> {
  const encoding = operation === 'preview' ? c.req.query('encoding') ?? 'auto' : 'auto'
  if (!isTextEncoding(encoding)) return c.json({ error: 'invalid_text_encoding' }, 400)
  const download = operation === 'raw' && c.req.query('download') === '1'
  const ifRange = c.req.header('If-Range')
  try {
    const result = await localFiles(base, operation, path, c.req.raw.signal, maxBytes, encoding,
      (target, etag) => c.req.method === 'GET' && (download || seekable(mime(target))) &&
        (ifRange === undefined || ifRange === etag) ? c.req.header('Range') ?? null : null,
      download)
    if (result.operation === 'files') {
      return c.json({ ...identity, path: result.path,
        workdir: { kind: 'local', displayPath: result.base, ...(scope ? { scope } : {}) }, entries: result.entries })
    }
    if (result.operation === 'raw') {
      const contentType = mime(result.target)
      const { range, size, stream } = result
      const exposed = download ? ['Content-Range', 'Accept-Ranges', 'ETag', 'Content-Encoding'] : []
      if (contentType.startsWith('image/')) exposed.push('X-Shadow-Source-Path')
      const status = !stream ? 416 : range ? 206 : 200
      const length = !stream ? 0 : range ? range.end - range.start + 1 : size
      try {
        const head = c.req.method === 'HEAD'
        if (head) await stream?.cancel()
        return new Response(head ? null : stream, {
          status,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(length),
            ...(download || seekable(contentType) ? { 'Accept-Ranges': 'bytes' } : {}),
            ...(result.etag ? { ETag: result.etag } : {}),
            ...(!stream ? { 'Content-Range': `bytes */${size}` }
              : range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}),
            'Cache-Control': 'no-cache',
            'Access-Control-Allow-Origin': '*',
            ...(contentType.startsWith('image/') ? {
              'X-Shadow-Source-Path': encodeURIComponent(result.target),
            } : {}),
            ...(exposed.length ? { 'Access-Control-Expose-Headers': exposed.join(', ') } : {}),
          },
        })
      } catch (error) {
        await stream?.cancel()
        throw error
      }
    }
    return c.json({ ...identity, ...result.preview,
      ...(scope === 'home' ? { sourcePath: result.target } : {}) })
  } catch (error) {
    if (error instanceof FileReadError) return c.json({ error: error.code }, 400)
    if (c.req.raw.signal.aborted) return c.json({ error: 'request_cancelled' }, 409)
    return c.json({ error: 'not_found', path }, 404)
  }
}
