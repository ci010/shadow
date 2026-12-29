import { isIP } from 'node:net'
import tls from 'node:tls'
import { privateRelayUrl } from '../../shared/iroh-relay.ts'

type Result = 'verified' | 'dns' | 'tcp' | 'tls' | 'cancelled' | 'skipped'

/** Independent of Iroh's per-endpoint resolver. Use the OS lookup and the
 * configured TLS name, never a public fallback, cached IP or application proxy.
 * This sends no application bytes and cannot authorize or publish a relay. */
export async function checkRelayDns(origin: string, signal: AbortSignal): Promise<Result> {
  const url = privateRelayUrl(origin)
  if (!url || url.hostname.startsWith('[') || isIP(url.hostname)) return 'skipped'
  if (signal.aborted) return 'cancelled'
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)])
  let stage: Result = 'dns'
  let socket: tls.TLSSocket | undefined
  try {
    socket = tls.connect({ host: url.hostname, port: Number(url.port || 443), servername: url.hostname,
      rejectUnauthorized: true })
    const result = Promise.withResolvers<Result>()
    const abort = () => result.resolve(signal.aborted ? 'cancelled' : stage)
    deadline.addEventListener('abort', abort, { once: true })
    try {
      socket.on('lookup', (err, address) => { if (!err && address && stage === 'dns') stage = 'tcp' })
      socket.once('connect', () => { stage = 'tls' })
      socket.once('error', () => result.resolve(stage))
      socket.once('close', () => result.resolve(stage))
      socket.once('secureConnect', () => result.resolve(socket?.authorized ? 'verified' : 'tls'))
      return await result.promise
    } finally { deadline.removeEventListener('abort', abort) }
  } catch { return 'skipped' }
  finally { socket?.destroy() }
}
