import { createHash } from 'node:crypto'
import { copyFile, mkdir, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { parseMediaFromContent, rewriteMediaInContent } from '../utils/media-parse.ts'
import type { ResolvedSessionLocations } from './locality.ts'

const MAX_ARCHIVED_TEMP_MEDIA_BYTES = 50 * 1024 * 1024

function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !!rel && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

function sanitizeFilename(name: string): string {
  const ext = extname(name).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16)
  const stem = basename(name, extname(name))
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'attachment'
  return `${stem}${ext}`
}

async function resolveTempRoots(customRoots?: readonly string[]): Promise<string[]> {
  const candidates = new Set<string>(customRoots ?? [tmpdir()])
  if (!customRoots && process.platform === 'darwin') {
    candidates.add('/tmp')
    candidates.add('/private/tmp')
  }
  const resolved: string[] = []
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate)) continue
    resolved.push(resolve(candidate))
    try {
      const real = await realpath(candidate)
      if (real && isAbsolute(real)) resolved.push(resolve(real))
    } catch { /* ignore unavailable temp roots */ }
  }
  return [...new Set(resolved)]
}

/**
 * Archive `MEDIA:` directives that point to OS temp files (e.g. `/tmp/...`) into
 * `<sessionDataDir>/uploads/archived/` and rewrite those directives in `content`
 * so `/api/media` can serve them reliably after the turn and across reloads.
 *
 * Files already inside `uploads/` or the local `workdir`, URLs, remote/layerfs
 * workdirs, missing files, symlinks escaping temp roots, or oversized files are
 * left untouched.
 */
export async function normalizeAssistantMediaContent(
  content: string,
  locations: Pick<ResolvedSessionLocations, 'sessionDataDir' | 'workdir'>,
  signal?: AbortSignal,
  options?: { tempRoots?: readonly string[] },
): Promise<string> {
  if (!content) return content
  const { media } = parseMediaFromContent(content)
  if (!media?.length) return content

  const uploadsRoot = resolve(locations.sessionDataDir, 'uploads')
  const localWorkdir = locations.workdir.available && locations.workdir.locality === 'local'
    ? resolve(locations.workdir.path)
    : undefined

  let tempRoots: string[] | undefined
  const rewrites = new Map<string, string>()

  for (const target of media) {
    signal?.throwIfAborted()
    if (!isAbsolute(target) || target.includes('\0') || /^https?:\/\//i.test(target) || /^data:/i.test(target)) continue
    const normalized = resolve(target)
    if (within(uploadsRoot, normalized)) continue
    if (localWorkdir && within(localWorkdir, normalized)) continue

    const inSessionData = within(locations.sessionDataDir, normalized)
    if (!inSessionData) {
      tempRoots ??= await resolveTempRoots(options?.tempRoots)
      if (!tempRoots.some(root => within(root, normalized))) continue
    }

    let realTarget: string
    try {
      realTarget = await realpath(normalized)
    } catch {
      continue
    }
    if (inSessionData) {
      let realSessionData: string
      try {
        realSessionData = await realpath(locations.sessionDataDir)
      } catch {
        continue
      }
      if (!within(realSessionData, realTarget)) continue
    } else if (!tempRoots!.some(root => within(root, realTarget))) {
      continue
    }

    let info
    try {
      info = await stat(realTarget)
    } catch {
      continue
    }
    if (!info.isFile() || info.size <= 0 || info.size > MAX_ARCHIVED_TEMP_MEDIA_BYTES) continue

    const archiveDir = join(uploadsRoot, 'archived')
    await mkdir(archiveDir, { recursive: true })
    const hash = createHash('sha256')
      .update(`${realTarget}\0${info.size}\0${Math.trunc(info.mtimeMs)}`)
      .digest('hex')
      .slice(0, 12)
    const destName = `${hash}-${sanitizeFilename(basename(target))}`
    const destPath = join(archiveDir, destName)
    try {
      await copyFile(realTarget, destPath)
    } catch {
      continue
    }
    rewrites.set(target, `uploads/archived/${destName}`)
  }

  if (!rewrites.size) return content
  return rewriteMediaInContent(content, path => rewrites.get(path))
}
