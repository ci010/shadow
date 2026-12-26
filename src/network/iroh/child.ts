import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { Connection, Endpoint } from '@number0/iroh'
import type { ProtectedDeviceKeyStore } from '../../cluster/device-credentials.ts'
import { parseIrohInvitation, parseIrohTarget, redeemInvitation, type IrohTarget } from './admission.ts'
import { configuredRelay, DATA_ALPN, insertPrivateRelay, loadEndpointKey, openDeviceEndpoint, privateHost,
  SHADOW_ALPN } from './endpoint.ts'
import { submitPresentation } from './enrollment.ts'
import { listenChild } from './transport.ts'
import { dialDevice } from './discovery.ts'
import { watchListener } from './restart.ts'

interface ChildIdentity {
  dataDir: string
  localNodeId: string
  mainEndpoint: string
  keyStore: ProtectedDeviceKeyStore
}

interface Binding {
  version: 1
  nodeId: string
  peerId: string
  target: IrohTarget
}

const path = (dir: string) => join(dir, 'iroh-target.v1.json')

// A saved binding pins both the transport and Main. In particular, never use
// a stale HTTP bootstrap to send device challenges from an Iroh data directory.
export async function hasMatchingChildBinding(child: ChildIdentity) {
  return !!await readBinding(child)
}

export function checkInvitation(mainEndpoint: string, text: string, offerId: string, pin: string) {
  const invitation = parseIrohInvitation(text)
  if (`iroh://${invitation.transport.endpointId}` !== mainEndpoint || invitation.offerId !== offerId || invitation.pin !== pin) {
    throw new TypeError('Iroh invitation does not match the pairing request')
  }
  return invitation
}

async function readBinding(child: ChildIdentity): Promise<Binding | undefined> {
  let raw: string
  try { raw = await readFile(path(child.dataDir), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const record = JSON.parse(raw)
  const target = parseIrohTarget(record?.target)
  if (record.version !== 1 || record.nodeId !== child.localNodeId || typeof record.peerId !== 'string' ||
      `iroh://${target.endpointId}` !== child.mainEndpoint) throw new TypeError('Saved Iroh identity does not match Child configuration')
  return { version: 1, nodeId: child.localNodeId, peerId: record.peerId, target }
}

async function saveBinding(dir: string, binding: Binding) {
  await mkdir(dir, { recursive: true })
  const temporary = `${path(dir)}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(binding)); await file.sync() } finally { await file.close() }
    await rename(temporary, path(dir))
  } finally { await rm(temporary, { force: true }) }
}

async function identity(child: ChildIdentity, create: boolean, signal: AbortSignal) {
  const binding = await readBinding(child)
  if (!binding && !create) throw new Error('Missing paired Iroh target; check the Child data directory')
  const bytes = await loadEndpointKey(child.keyStore, `child:${child.localNodeId}`, !binding && create, signal)
  const { SecretKey } = await import('@number0/iroh')
  const key = SecretKey.fromBytes(bytes)
  const peerId = key.public().toString()
  if (binding && binding.peerId !== peerId) throw new Error('Protected Iroh key does not match paired endpoint')
  return { binding, bytes, key, peerId }
}

// Prefer the most specific on-link interface. No match leaves the existing
// LAN preference / unrestricted private-relay routing to openDeviceEndpoint.
export function childLanHost(target: IrohTarget,
  interfaces: Pick<import('node:os').NetworkInterfaceInfo, 'address' | 'internal' | 'netmask'>[] =
    Object.values(networkInterfaces()).flatMap(records => records ?? [])) {
  if (target.addresses.length && target.addresses.every(a => a.startsWith('127.0.0.1:'))) return '127.0.0.1'
  const ipv4 = (ip: string) => ip.split('.').reduce((acc, part) => (acc << 8) | Number(part), 0)
  const hosts = target.addresses.filter(a => !a.startsWith('127.')).map(a => ipv4(a.split(':')[0]))
  return interfaces.filter(i => !i.internal && privateHost(i.address) && ipv4(i.netmask) !== 0 &&
    hosts.some(ip => ((ip ^ ipv4(i.address)) & ipv4(i.netmask)) === 0))
    .sort((a, b) => ipv4(b.netmask) - ipv4(a.netmask))[0]?.address
}

export async function pairIrohChild(child: ChildIdentity, text: string, offerId: string, pin: string,
  options: Parameters<typeof submitPresentation>[3], signal: AbortSignal) {
  checkInvitation(child.mainEndpoint, text, offerId, pin)
  const { key, bytes, peerId, binding } = await identity(child, !options.existingReference, signal)
  const invitation = await redeemInvitation(text, key, signal)
  const { admissionTicket: _, ...publicTarget } = invitation.transport
  const target = parseIrohTarget(publicTarget)
  // Only the first presentation stages recovery hints. A failed retry must
  // never replace the last known route, even if the peer accepted QUIC.
  const ep = await openDeviceEndpoint({ secretKey: bytes, accept: false, relayUrl: target.relayUrl, host: childLanHost(target), signal })
  try {
    const conn = await dialDevice(ep, target, SHADOW_ALPN, signal)
    const next = { version: 1 as const, nodeId: child.localNodeId, peerId, target }
    if (!binding) await saveBinding(child.dataDir, next)
    const pending = await submitPresentation(ep, conn, invitation, options, signal)
    if (binding) await saveBinding(child.dataDir, next)
    return pending
  } finally { await ep.close() }
}

/** The listener stays stable across reconnects. A relay change takes effect only
 * on the next QUIC dial; it must never tear down active workbench streams. */
export async function openChildBridge(child: ChildIdentity, signal: AbortSignal,
  { hint, supervised = false }: { hint?: IrohTarget; supervised?: boolean } = {}) {
  const { binding, bytes } = await identity(child, false, signal)
  if (!binding) throw new Error('Missing paired Iroh target')
  // A replacement invitation is only a dial hint, not a new identity or a
  // persistent route. Only the pinned Main may publish a route for recovery.
  const dialHint = hint && parseIrohTarget(hint)
  if (dialHint && dialHint.endpointId !== binding.target.endpointId) throw new Error('Iroh Main identity changed')
  const lifetime = new AbortController()
  const stopped = AbortSignal.any([signal, lifetime.signal])
  let endpoint: Endpoint | undefined
  let connection: Connection | undefined
  let dialing: Promise<Connection> | undefined
  let lanWatch: AbortController | undefined
  let onTargetChange: (() => void) | undefined
  async function dial(target: IrohTarget) {
    const deadline = AbortSignal.any([stopped, AbortSignal.timeout(12_000)])
    await endpoint?.close()
    endpoint = await openDeviceEndpoint({ secretKey: bytes, accept: false, relayUrl: target.relayUrl, host: childLanHost(target), signal: deadline })
    try {
      const conn = await dialDevice(endpoint, target, DATA_ALPN, deadline)
      deadline.throwIfAborted()
      if (conn.remoteId().toString() !== target.endpointId || !Buffer.from(conn.alpn()).equals(DATA_ALPN)) {
        throw new Error('Unexpected Iroh Main connection')
      }
      if (supervised && binding && !target.relayUrl) {
        const ep = endpoint
        // An authenticated refresh may have replaced stale port hints since
        // the first dial. This LAN-only check never adopts or writes a route.
        lanWatch = new AbortController()
        void watchListener(conn, signal => dialDevice(ep, binding.target, DATA_ALPN, signal),
          AbortSignal.any([stopped, lanWatch.signal]), () => {
            if (connection === conn) onTargetChange?.()
          }).catch(() => { /* Connection closed, or an older Main. */ })
      }
      connection = conn
      return conn
    } catch (error) {
      await endpoint.close()
      endpoint = undefined
      throw error
    }
  }
  const connect = async (allowDial: boolean) => {
    stopped.throwIfAborted()
    if (connection && connection.closeReason() === null) return connection
    if (!allowDial) throw new Error('Iroh Main offline')
    return dialing ??= dial(dialHint ?? binding.target).finally(() => { dialing = undefined })
  }
  // Only the running Child's connection supervisor redials. A stale workbench
  // request must neither wait behind discovery nor get sent after reconnect.
  // Standalone pairing/upgrade probes have no supervisor and dial on demand.
  const listener = await listenChild(() => connect(!supervised))
  const apiBase = `http://127.0.0.1:${listener.port}`
  let refresh: Promise<void> | undefined
  let online: AbortController | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let closing: Promise<void> | undefined
  async function refreshTarget(token: string, deadline: AbortSignal) {
    const response = await fetch(`${apiBase}/nodes/v1/iroh/target`, { signal: deadline, redirect: 'error',
      headers: { Authorization: `ShadowDevice ${token}` } })
    if (response.status !== 200) { await response.body?.cancel(); throw new Error('Iroh workbench grant rejected') }
    const target = parseIrohTarget(await response.json())
    deadline.throwIfAborted()
    if (!binding || target.endpointId !== binding.target.endpointId) throw new Error('Iroh Main identity changed')
    if (JSON.stringify(target) !== JSON.stringify(binding.target)) {
      await saveBinding(child.dataDir, { ...binding, target })
      binding.target = target
    }
    return target
  }
  return {
    apiBase, refreshTarget,
    async connect() { await connect(true) },
    online(grant: (signal: AbortSignal) => Promise<string | null>) {
      if (online || stopped.aborted) return
      online = new AbortController()
      const epoch = AbortSignal.any([stopped, online.signal])
      const poll = () => {
        if (refresh || epoch.aborted) return
        refresh = (async () => {
          const deadline = AbortSignal.any([epoch, AbortSignal.timeout(12_000)])
          const token = await grant(deadline)
          if (!token || deadline.aborted) return
          const active = endpoint
          const target = await refreshTarget(token, deadline)
          // Saving first keeps the route available on restart. If the native
          // update fails, retry even when the next response is identical.
          if (supervised && active && active === endpoint && !deadline.aborted && target.relayUrl && !configuredRelay(active)) {
            await insertPrivateRelay(active, target.relayUrl)
            if (active === endpoint) lanWatch?.abort()
          }
        })().catch(() => {
          if (!epoch.aborted) console.warn('[child] Iroh address refresh failed; retaining last known Main target')
        }).finally(() => { refresh = undefined })
        return refresh
      }
      // Don't lose the edge if a request sampled the old route just before
      // Main published its relay. Only one notification is read per connection.
      onTargetChange = () => { if (refresh) void refresh.then(poll); else void poll() }
      // A previous epoch's aborted fetch must settle before polling again.
      timer = setInterval(poll, 60_000).unref()
      return refresh ? refresh.then(poll) : poll()
    },
    offline() {
      onTargetChange = undefined
      online?.abort()
      online = undefined
      clearInterval(timer)
      timer = undefined
    },
    close() {
      return closing ??= (async () => {
        lifetime.abort()
        clearInterval(timer)
        connection?.close(0n, Buffer.from('Child stopped'))
        const closed = listener.close()
        await dialing?.catch(() => {})
        await Promise.all([closed, endpoint?.close(), refresh])
      })()
    },
  }
}
