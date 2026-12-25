import { randomBytes } from 'node:crypto'
import timers from 'node:timers/promises'
import type { Connection } from '@number0/iroh'
import { DATA_ALPN } from './endpoint.ts'

// One opaque marker per listener, never persisted or used as a credential.
// One reliable, optional unidirectional stream. The HTTP bridge uses only
// bidirectional streams; older peers ignore this and retain native timeouts.
const prefix = Buffer.from('shadow/listener/1:')
export function listenerMarker() { return Buffer.concat([prefix, randomBytes(16)]) }

export async function announceListener(conn: Connection, marker: Uint8Array) {
  const stream = await conn.openUni()
  await stream.writeAll(marker)
  await stream.finish()
}

async function readMarker(conn: Connection) {
  const bytes = Buffer.from(await (await conn.acceptUni()).readToEnd(prefix.length + 16))
  if (bytes.length === prefix.length + 16 && bytes.subarray(0, prefix.length).equals(prefix)) return bytes
}

/** After an abrupt Main exit the original QUIC session can appear healthy for
 * >30s. Silence alone is NOT a reason to interrupt jobs. Confirm a different
 * listener on a second pinned connection before retiring a silent LAN link. */
export async function watchListener(conn: Connection, dial: (signal: AbortSignal) => Promise<Connection>, lifetime: AbortSignal) {
  const marker = await readMarker(conn)
  if (!marker || lifetime.aborted || conn.closeReason() !== null) return
  const stop = new AbortController()
  const signal = AbortSignal.any([lifetime, stop.signal])
  const finish = () => stop.abort()
  void conn.closed().then(finish, finish)
  let last = conn.stats(), quiet = 0, sent = 0, attempts = 0
  while (!signal.aborted) {
    await timers.setTimeout(2000, undefined, { signal, ref: false })
    if (conn.closeReason() !== null) return
    const next = conn.stats()
    if (next.udpRxDatagrams !== last.udpRxDatagrams) {
      quiet = sent = attempts = 0
    } else {
      quiet++
      if (next.udpTxDatagrams > last.udpTxDatagrams) sent++
    }
    last = next
    // No new traffic on an idle or flowing link. If Main was still down,
    // allow just one more check after four further silent samples.
    if (attempts >= 2 || quiet < 4 || sent < 2) continue
    attempts++
    quiet = 0
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    const probe = await dial(deadline).catch(() => undefined)
    if (!probe) continue
    attempts = 2
    if (probe.stableId() === conn.stableId()) continue
    const close = () => probe.close(0n, Buffer.alloc(0))
    deadline.addEventListener('abort', close, { once: true })
    try {
      if (deadline.aborted || !probe.remoteId().equals(conn.remoteId()) || !Buffer.from(probe.alpn()).equals(DATA_ALPN)) continue
      const current = await readMarker(probe).catch(() => undefined)
      if (current && !current.equals(marker) && !deadline.aborted && conn.closeReason() === null &&
          conn.stats().udpRxDatagrams === next.udpRxDatagrams) {
        conn.close(0n, Buffer.from('Main restarted'))
        return
      }
    } finally { deadline.removeEventListener('abort', close); close() }
  }
}
