import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { writePrivateFile } from '../utils/private-file.ts'

// One Main process owns each Project's stream. Shared by all stream instances in
// this module, NOT a cross-process exclusion mechanism. Never open the same
// Project data with two Main processes (including dev and packaged instances).
const tails = new Map<string, Promise<void>>()
interface CachedDocument {
  readonly mtimeMs: number
  readonly size: number
  readonly state: unknown
}
const cache = new Map<string, CachedDocument>()

export function enqueueStreamWrite<T>(file: string, action: () => T): Promise<T> {
  const key = resolve(file)
  const result = (tails.get(key) ?? Promise.resolve()).then(action)
  const tail = result.then(() => {}, () => {}) // A failed job must not poison later arrivals.
  tails.set(key, tail)
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key) })
  return result
}
export async function drainStreamWrites(file: string): Promise<void> {
  // Call after quiescing producers; include work admitted while awaiting a tail.
  while (tails.has(resolve(file))) await tails.get(resolve(file))
}

/** No lock files, reclaim or deletion. Only used inside the Project stream FIFO. */
export class StreamDocument<T> {
  constructor(private file: string, private parse: (value: unknown) => T) {}
  read(fallback: T): T {
    const key = resolve(this.file)
    if (!existsSync(this.file)) {
      cache.delete(key)
      return fallback
    }
    const stat = statSync(this.file)
    const cached = cache.get(key)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return structuredClone(cached.state) as T
    }
    const parsed = this.parse(JSON.parse(readFileSync(this.file, 'utf8')))
    cache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, state: structuredClone(parsed) })
    return parsed
  }
  save(state: T, serialized?: string): void {
    const key = resolve(this.file)
    // Callers that already validated newly added items may pass pre-serialized JSON
    // to avoid re-validating every retained event on each append.
    const validated = serialized === undefined ? this.parse(state) : state
    const payload = `${serialized ?? JSON.stringify(validated)}\n`
    mkdirSync(dirname(this.file), { recursive: true })
    writePrivateFile(this.file, payload)
    const stat = statSync(this.file)
    cache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, state: structuredClone(validated) })
  }
}
