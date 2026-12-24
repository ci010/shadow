import { createHash, randomBytes } from 'node:crypto'
import type { Endpoint } from '@number0/iroh'
import type { ProtectedDeviceKeyStore } from '../../cluster/device-credentials.ts'

export const SHADOW_ALPN = new TextEncoder().encode('shadow/device/1')

// Secret Service expects text. Keep a distinct record format and storage slot
// even when Shadow device credentials use the same logical identifier.
const keyPrefix = 'iroh-v1:'
const pendingCreates = new Map<string, Promise<void>>()
export async function loadEndpointKey(
  store: ProtectedDeviceKeyStore, keyId: string, create: boolean, signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted()
  if (!keyId.trim()) throw new TypeError('Missing iroh key identifier')
  const slot = 'iroh-' + createHash('sha256').update(keyId).digest('hex')
  // The store has no atomic create. Serialize simultaneous first starts in
  // this process, reloading from each caller's own store after the prior save.
  if (!create) return readKey(store, slot, false, signal)
  const previous = pendingCreates.get(slot)
  const done = Promise.withResolvers<void>()
  pendingCreates.set(slot, done.promise)
  try {
    await previous
    signal.throwIfAborted()
    return await readKey(store, slot, true, signal)
  } finally {
    if (pendingCreates.get(slot) === done.promise) pendingCreates.delete(slot)
    done.resolve()
  }
}

async function readKey(store: ProtectedDeviceKeyStore, slot: string, create: boolean, signal: AbortSignal) {
  const stored = await store.load(slot, signal)
  signal.throwIfAborted()
  if (stored === null) {
    if (!create) throw new Error('Missing paired iroh endpoint key')
    const key = randomBytes(32)
    await store.save(slot, Buffer.from(keyPrefix + key.toString('hex')), signal)
    signal.throwIfAborted()
    return key
  }
  const record = Buffer.from(stored).toString('utf8')
  const hex = record.slice(keyPrefix.length)
  if (!record.startsWith(keyPrefix) || !/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error('Invalid protected iroh endpoint key')
  }
  return Buffer.from(hex, 'hex')
}

interface EndpointOptions {
  secretKey: Uint8Array
  accept: boolean
  signal?: AbortSignal
}

export async function openPrivateEndpoint(options: EndpointOptions & { relayUrl: string }): Promise<Endpoint> {
  options.signal?.throwIfAborted()
  const url = URL.parse(options.relayUrl)
  if (!url || url.protocol !== 'https:' || url.port === '0' ||
    (options.relayUrl !== url.origin && options.relayUrl !== url.origin + '/')) {
    throw new TypeError('Expected a private HTTPS relay origin')
  }
  return bind(options, url)
}

export async function openLoopbackEndpointForTest(options: EndpointOptions): Promise<Endpoint> {
  return bind(options, null)
}

// Never use Endpoint.bind or N0DisableRelay: both install public discovery.
// The caller owns close() once binding succeeds; native bind has no abort API.
async function bind({ secretKey, accept, signal }: EndpointOptions, relay: URL | null): Promise<Endpoint> {
  signal?.throwIfAborted()
  const { Endpoint, RelayMode, RelayProtocolVersion } = await import('@number0/iroh')
  signal?.throwIfAborted()
  const builder = Endpoint.builder()
  builder.applyMinimal()
  builder.secretKey(secretKey)
  builder.alpns(accept ? [SHADOW_ALPN] : [])
  builder.minRelayProtocolVersion(RelayProtocolVersion.V3)
  if (relay) {
    builder.relayMode(RelayMode.customFromUrls([relay.href]))
  } else {
    builder.relayMode(RelayMode.disabled())
    builder.bindAddr('127.0.0.1:0')
    builder.bindAddr('[::1]:0')
  }
  const endpoint = await builder.bind()
  if (signal?.aborted) {
    await endpoint.close()
    signal.throwIfAborted()
  }
  return endpoint
}
