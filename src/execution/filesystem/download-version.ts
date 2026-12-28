import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

/** Use the open descriptor, never a second path lookup. Large downloads rely
 * on stable file identity and high-resolution change times; decline resume
 * when those are missing or appear coarse. Don't pre-read a whole large file. */
export async function downloadVersion(file: FileHandle, info: BigIntStats, signal: AbortSignal): Promise<{
  etag: string; snapshot?: Buffer<ArrayBuffer>
} | undefined> {
  const hash = createHash('sha256')
  if (info.size <= 64n * 1024n) {
    // Small files can be rewritten several times in a single filesystem tick.
    const bytes = Buffer.alloc(Number(info.size))
    const read = await file.read(bytes, 0, bytes.length, 0)
    signal.throwIfAborted()
    if (read.bytesRead !== bytes.length) return undefined
    hash.update('content:').update(bytes)
    return { etag: `"${hash.digest('base64url')}"`, snapshot: bytes }
  }
  const { dev, ino, size, birthtimeNs, ctimeNs, mtimeNs } = info
  if (!dev || !ino || !ctimeNs || !mtimeNs || (ctimeNs % 1_000_000n === 0n && mtimeNs % 1_000_000n === 0n)) return undefined
  hash.update(`descriptor:${dev}:${ino}:${size}:${birthtimeNs}:${ctimeNs}:${mtimeNs}`)
  return { etag: `"${hash.digest('base64url')}"` }
}
