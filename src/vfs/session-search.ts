import { AsyncLocalStorage } from 'node:async_hooks'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { formatSessionHistory } from '../sessions/history-view.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import { PhysicalHistoryOwnershipError } from '../sessions/session-history.ts'
import type { ExecutionContext } from '../tools/context.ts'

const MAX_ENTRIES = 8192
const MAX_BYTES = 32 * 1024 * 1024
const MAX_ENTRY_BYTES = 256 * 1024
const MAX_CHARS = 512 * 1024
const LIFETIME_MS = 60 * 60_000
// Capture bootstrap context at module load, outside individual search turns.
const outsideSearch = AsyncLocalStorage.snapshot()
const compression = { chunkSize: 4096, params: { [constants.ZSTD_c_compressionLevel]: 1 } }

// Preserve every UTF-16 code unit (including isolated surrogates). Avoid
// retaining zlib's oversized output slab for each compressed overview.
function pack(text: string) {
  if (text.length < 4096) {
    if (/[^\x00-\xff]/.test(text)) return { body: text, bytes: 2 * text.length }
    const body = Buffer.allocUnsafeSlow(text.length)
    body.write(text, 'latin1')
    return { body, bytes: body.length }
  }
  const compressed = zstdCompressSync(Buffer.from(text, 'utf16le'), compression)
  const body = Buffer.allocUnsafeSlow(compressed.length)
  compressed.copy(body)
  return { body, bytes: body.length, compressed: true }
}

type Entry = ReturnType<typeof pack> & { stamp: string }

/** Per mount, for deferred root grep only. The caller still checks the actor,
 * enumerates visible sessions and renders fresh metadata on every request. */
export class SessionSearchCache {
  private readonly entries = new Map<string, Entry>()
  private bytes = 0
  private expiry?: NodeJS.Timeout
  private saturated = false

  // Fixed generation from first insertion. Neither traffic nor changes extend
  // deleted entries' lifetime or reserve the entire budget for one actor.
  private armExpiry() {
    this.expiry = outsideSearch(() =>
      setTimeout(SessionSearchCache.expire, LIFETIME_MS, new WeakRef(this)).unref())
  }

  private static expire(ref: WeakRef<SessionSearchCache>) {
    const cache = ref.deref()
    if (!cache) return
    cache.expiry = undefined
    cache.entries.clear()
    cache.saturated = false
    cache.bytes = 0
  }

  private remember(key: string, stamp: string, text: string) {
    if (text.length > MAX_CHARS) return
    const packed = pack(text)
    // Don't evict the entire working set on every sequential catalog scan.
    const bytes = 2 * (key.length + stamp.length) + packed.bytes
    if (bytes > MAX_ENTRY_BYTES) return
    if (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_BYTES) {
      this.saturated = true
      return
    }
    if (!this.expiry) this.armExpiry()
    this.entries.set(key, { ...packed, stamp, bytes })
    this.bytes += bytes
  }

  async overview(sessions: Pick<SessionManager, 'getHistory' | 'getSessionState'> & Partial<Pick<SessionManager, 'searchHistoryVersion'>>,
    state: SessionState, context: ExecutionContext): Promise<string | undefined> {
    if (!sessions.searchHistoryVersion) return
    const id = state.sessionId
    const physicalId = physicalSessionId(state)
    const key = JSON.stringify([context.projectId, context.sessionId, id, physicalId])
    if (this.saturated && !this.entries.has(key)) return
    const stamp = await sessions.searchHistoryVersion(state, physicalId)
    context.signal.throwIfAborted()
    if (stamp === undefined) return
    const hit = this.entries.get(key)
    if (hit?.stamp === stamp) {
      if (typeof hit.body === 'string') return hit.body
      return hit.compressed ? zstdDecompressSync(hit.body).toString('utf16le') : hit.body.toString('latin1')
    }
    if (hit) {
      this.entries.delete(key)
      this.bytes -= hit.bytes
      this.saturated = false
    }
    // Pin the source: an activation during a miss must never populate a
    // durable cache entry with a transient in-memory transcript.
    let history
    try {
      history = await sessions.getHistory(id, { physicalId, maxMessages: Number.MAX_SAFE_INTEGER })
    } catch (error) {
      if (!(error instanceof PhysicalHistoryOwnershipError)) throw error
      context.signal.throwIfAborted()
      const current = await sessions.searchHistoryVersion(state, physicalId)
      context.signal.throwIfAborted()
      // A missing probe alone could be a storage failure. Admission required
      // this exact live state; verify deletion/replacement before retrying.
      if (current === stamp || (current === undefined && sessions.getSessionState(id) === state
        && physicalSessionId(state) === physicalId)) throw error
      return
    }
    context.signal.throwIfAborted()
    const end = await sessions.searchHistoryVersion(state, physicalId)
    context.signal.throwIfAborted()
    if (end !== stamp) return
    const text = formatSessionHistory(history.messages, true, physicalId)
    if (!this.entries.has(key)) this.remember(key, stamp, text)
    return text
  }
}
