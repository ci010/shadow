import { createHash, randomBytes } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { Endpoint } from '@number0/iroh'
import type { ProtectedDeviceKeyStore } from '../../cluster/device-credentials.ts'

export const SHADOW_ALPN = new TextEncoder().encode('shadow/device/1')
export const PHONE_ALPN = Buffer.from('shadow/phone/1')
export const DATA_ALPN = Buffer.from('shadow/device-data/1')

export function privateHost(host: string) {
  return isIPv4(host) && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.0\.0\.1$)/.test(host)
}

export function privateAddress(address: string) {
  const match = /^([\d.]+):([1-9]\d{0,4})$/.exec(address)
  return !!match && privateHost(match[1]) && Number(match[2]) <= 65535
}

export function lanHost() {
  const interfaces = Object.entries(networkInterfaces()).flatMap(([name, records]) =>
    (records ?? []).filter(i => !i.internal && privateHost(i.address)).map(i => ({ name, address: i.address })))
  // Prefer Wi-Fi/Ethernet over VPN or container bridges when both are private.
  return (interfaces.find(i => /^(en|eth|wl|wi-fi|以太网|无线局域网)/i.test(i.name)) ?? interfaces[0])?.address
}

export function officialRelay(url: URL) {
  return /(^|\.)(iroh\.network|iroh\.link|iroh\.com|number0\.net)\.?$/.test(url.hostname)
}

const configured = new WeakMap<Endpoint, { relay?: string; host?: string }>()
export function configuredRelay(ep: Endpoint) { return configured.get(ep)?.relay }

/** Mutate only the relay map. Endpoint identity, sockets and established
 * direct connections stay in place. Callers serialize changes per endpoint. */
export async function insertPrivateRelay(ep: Endpoint, origin: string) {
  const state = configured.get(ep)
  const url = URL.parse(origin)
  if (!state || ep.isClosed() || !url || url.protocol !== 'https:' || url.origin !== origin || url.port || officialRelay(url)) {
    throw new TypeError('Expected an open endpoint and a private HTTPS relay origin')
  }
  if (state.relay === origin) return
  if (state.relay) throw new Error('Remove the previous relay before attaching a new one')
  await ep.insertRelay({ url: url.href, quicPort: 7842 })
  state.relay = origin
}

/** Re-run native home selection on the *same* map entry. Iroh 1.7 schedules
 * a fresh network report on insert, without a remove/insert gap or a UDP
 * rebind. A configured but unselected relay has no active dial loop yet. */
export async function refreshPrivateRelay(ep: Endpoint, origin: string) {
  if (configuredRelay(ep) !== origin || ep.isClosed()) throw new Error('Relay binding changed')
  await ep.insertRelay({ url: new URL(origin).href, quicPort: 7842 })
}

export async function removePrivateRelay(ep: Endpoint, origin: string) {
  const state = configured.get(ep)
  if (!state?.relay || state.relay !== origin) return
  await ep.removeRelay(new URL(origin).href)
  state.relay = undefined
}

export function localAddresses(ep: Endpoint): string[] {
  const host = configured.get(ep)?.host
  return ep.addr().directAddresses().filter(a => privateAddress(a) &&
    (host ? a.startsWith(host + ':') : !a.startsWith('127.'))).slice(0, 8)
}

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
  host?: string
  port?: number
}

export async function openDeviceEndpoint(options: EndpointOptions & { relayUrl?: string }): Promise<Endpoint> {
  const port = options.port ?? (options.accept && options.host !== '127.0.0.1' ? 43972 : 0)
  if (options.relayUrl !== undefined) return openPrivateEndpoint({ ...options, port, relayUrl: options.relayUrl })
  return bind({ ...options, port }, null)
}

export async function openPrivateEndpoint(options: EndpointOptions & { relayUrl: string }): Promise<Endpoint> {
  options.signal?.throwIfAborted()
  const url = URL.parse(options.relayUrl)
  if (!url || url.protocol !== 'https:' || officialRelay(url) || url.port === '0' ||
    (options.relayUrl !== url.origin && options.relayUrl !== url.origin + '/')) {
    throw new TypeError('Expected a private HTTPS relay origin')
  }
  return bind(options, url)
}

export async function openLoopbackEndpointForTest(options: EndpointOptions): Promise<Endpoint> {
  return bind({ ...options, host: '127.0.0.1' }, null)
}

// Never use Endpoint.bind or N0DisableRelay: both install public discovery.
// The caller owns close() once binding succeeds; native bind has no abort API.
async function bind({ secretKey, accept, signal, host, port = 0 }: EndpointOptions, relay: URL | null): Promise<Endpoint> {
  signal?.throwIfAborted()
  if (host !== undefined && !privateHost(host)) throw new TypeError('Expected a private IPv4 address')
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('Invalid UDP port')
  if (!relay && !host) {
    host = lanHost()
    if (!host) throw new Error('No private IPv4 interface available for Iroh')
  }
  const { Endpoint, RelayMode, RelayProtocolVersion } = await import('@number0/iroh')
  signal?.throwIfAborted()
  const builder = Endpoint.builder()
  builder.applyMinimal()
  builder.secretKey(secretKey)
  builder.alpns(accept ? [SHADOW_ALPN, DATA_ALPN, PHONE_ALPN] : [])
  builder.minRelayProtocolVersion(RelayProtocolVersion.V3)
  // Disabled omits the native relay transport: insertRelay can then resolve
  // without ever connecting. An empty custom map allows hot-add without n0.
  builder.relayMode(RelayMode.customFromUrls(relay ? [relay.href] : []))
  if (host) {
    builder.bindAddr(`${host}:${port}`)
    // bindAddr overrides one address family only. Never leave v6 on [::] for LAN.
    builder.bindAddr('[::1]:0')
  } else if (port) builder.bindAddr(`0.0.0.0:${port}`)
  const endpoint = await builder.bind()
  configured.set(endpoint, { host, relay: relay?.origin })
  if (signal?.aborted) {
    await endpoint.close()
    signal.throwIfAborted()
  }
  return endpoint
}
