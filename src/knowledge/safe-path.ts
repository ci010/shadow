import { lstatSync, type Stats } from 'node:fs'
import { join, parse, relative, resolve, sep } from 'node:path'

export class KnowledgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 503 = 400,
  ) { super(message) }
}

/** Check from the filesystem root, not just the final file (Windows junctions included). */
export function safePath(path: string): Stats {
  const absolute = resolve(path)
  const root = parse(absolute).root
  const parts = relative(root, absolute).split(sep).filter(Boolean)
  let current = root
  let info = lstatSync(root)
  for (const part of parts) {
    if (!info.isDirectory()) throw new KnowledgeError('unsafe_knowledge_path', 'Knowledge ancestors must be directories', 403)
    current = join(current, part)
    info = lstatSync(current)
    if (info.isSymbolicLink()) throw new KnowledgeError('unsafe_knowledge_path', 'Linked knowledge paths are not accessible', 403)
  }
  return info
}
