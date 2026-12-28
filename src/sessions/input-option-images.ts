import { lstat, open, realpath } from 'node:fs/promises'
import { extname, join, relative } from 'node:path'
import { uploadHeader } from '../utils/chat-image-file.ts'
import { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from '../utils/image-input.ts'
import { inlineOptionImageSchema, YieldError } from './input-request.ts'
import type { ResolvedSessionLocations } from './locality.ts'

/** Match /api/media?sessionId= private uploads, even when the workdir is
 * remote. Never look in a repository or treat a Child display path as local. */
export async function validateOptionImages(locations: ResolvedSessionLocations, paths: readonly string[], signal: AbortSignal) {
  if (!locations.workdir.available || locations.workdir.locality === 'layerfs') {
    throw new YieldError('invalid_request', 'Image choices require a conversation with available private media. Use text choices instead.')
  }
  for (const [index, path] of paths.entries()) {
    signal.throwIfAborted()
    try {
      const parts = inlineOptionImageSchema.parse(path).split('/')
      let target = await realpath(locations.sessionDataDir)
      for (const part of parts) {
        target = join(target, part)
        if ((await lstat(target)).isSymbolicLink()) throw new Error('Symlink')
      }
      if (relative(target, await realpath(target)) || !(await lstat(target)).isFile()) throw new Error('Invalid path')
      const file = await open(target, 'r')
      try {
        const stat = await file.stat()
        if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES) throw new Error('Invalid file')
        const { mime, width, height } = await uploadHeader(file)
        const suffix = extname(path).slice(1).toLowerCase()
        if (mime !== `image/${suffix === 'jpg' ? 'jpeg' : suffix}` || width * height > MAX_IMAGE_PIXELS) throw new Error('Invalid image')
      } finally { await file.close() }
    } catch {
      signal.throwIfAborted()
      throw new YieldError('invalid_request', `Image choice ${index + 1} must be an existing session upload (PNG, JPEG, GIF or WebP, at most 5 MiB and 25 MP).`)
    }
  }
}
