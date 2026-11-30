import type { Context } from 'hono'
import { EDIT_TEXT_LIMIT } from '../execution/filesystem/edit-text-contract.ts'
import { readEditableText, saveEditableText, TextEditError } from '../execution/filesystem/edit-text.ts'

async function editBody(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !request.body) {
    throw new TextEditError(415, 'Expected a JSON source edit.')
  }
  const limit = EDIT_TEXT_LIMIT * 6 + 256
  if (Number(request.headers.get('content-length')) > limit) throw new TextEditError(413, 'Source edit is too large.')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      request.signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) {
        void reader.cancel().catch(() => {})
        throw new TextEditError(413, 'Source edit is too large.')
      }
      if (value.length) chunks.push(value)
    }
  } finally { reader.releaseLock() }
  let data
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))) }
  catch { throw new TextEditError(400, 'Invalid JSON source edit.') }
  if (!data || typeof data.content !== 'string' || typeof data.version !== 'string' || !/^[a-f0-9]{64}$/.test(data.version)) {
    throw new TextEditError(400, 'A complete source and version are required.')
  }
  return { content: data.content as string, version: data.version as string }
}

function editFailure(c: Context, error: unknown): Response {
  if (error instanceof TextEditError) return c.json({ error: 'source_edit_rejected', message: error.message }, error.status)
  if (c.req.raw.signal.aborted) return c.json({ error: 'request_cancelled' }, 409)
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return c.json({ error: 'not_found' }, 404)
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return c.json({ error: 'permission_denied' }, 403)
  return c.json({ error: 'source_edit_failed' }, 500)
}

/** Resolve and authorize the owning local root after consuming the bounded body. */
export async function serveEditableText(c: Context, resolveRoot: () => Promise<string | Response>): Promise<Response> {
  c.header('Cache-Control', 'no-store')
  const paths = c.req.queries('path')
  if (paths?.length !== 1) return c.json({ error: 'invalid_path' }, 400)
  const signal = c.req.raw.signal
  let edit: Awaited<ReturnType<typeof editBody>> | undefined
  try {
    if (c.req.method === 'PUT') edit = await editBody(c.req.raw)
  } catch (error) { return editFailure(c, error) }
  const base = await resolveRoot()
  if (typeof base !== 'string') return base
  try {
    return c.json(edit ? await saveEditableText(base, paths[0], edit.content, edit.version, signal)
      : await readEditableText(base, paths[0], signal))
  } catch (error) { return editFailure(c, error) }
}
