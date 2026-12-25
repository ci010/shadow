import { createHash, randomBytes } from 'node:crypto'
import { createSocket, type Socket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import type { Connection, Endpoint } from '@number0/iroh'
import { parseIrohTarget, type IrohTarget } from './admission.ts'
import { configuredRelay, localAddresses, privateHost } from './endpoint.ts'

const group = '239.255.78.31'
const port = 43971
const loopback = '127.0.0.1'
const lastQuery = new WeakMap<Endpoint, number>()
const queryIntervalMs = 2000

// Discovery only supplies a hint. QUIC authenticates the requested endpoint ID.
// Fresh challenges avoid sending stable device IDs or any pairing/application data.
function tag(id: string, bytes: Buffer) {
  return createHash('sha256').update('shadow-lan-v1').update(id).update(bytes).digest().subarray(0, 16)
}

function interfaces(ep: Endpoint) {
  const local = Object.values(networkInterfaces()).flat()
  return localAddresses(ep).flatMap(address => {
    const [host, service] = address.split(':')
    const mask = local.find(i => i?.address === host)?.netmask
    if (!mask) return []
    const parts = host.split('.').map(Number)
    const bits = mask.split('.').map(Number)
    const onLink = (peer: string) => host === loopback ? peer === host :
      privateHost(peer) && peer !== loopback && peer.split('.').every((v, i) => ((Number(v) ^ parts[i]) & bits[i]) === 0)
    return [{ host, onLink, service: Number(service) }]
  }).slice(0, 4)
}

function close(socket: Socket) {
  try { socket.close() } catch { /* bind failed or already closed */ }
}

/** Passive, link-local only: no announcements, enumeration, or response fan-out. */
export function startDiscovery(ep: Endpoint): () => void {
  const id = ep.id().toString()
  const sockets = new Set<Socket>()
  let budget = 32, reset = Date.now() + 1000
  for (const { host, onLink, service } of interfaces(ep)) {
    // Unix can bind to the multicast address itself. Windows needs INADDR_ANY
    // for reception. Replies always leave via a socket pinned to the LAN NIC.
    const socket = createSocket({ type: 'udp4', reuseAddr: true })
    const reply = host === loopback ? socket : createSocket('udp4')
    sockets.add(socket)
    sockets.add(reply)
    const stop = () => {
      if (sockets.delete(socket)) close(socket)
      if (sockets.delete(reply)) close(reply)
    }
    socket.on('error', stop)
    socket.on('message', (msg, from) => {
      if (msg.length !== 32 || !from.port || ep.isClosed()) return
      if (Date.now() >= reset) { budget = 32; reset = Date.now() + 1000 }
      if (!budget || !onLink(from.address)) return
      budget--
      const nonce = msg.subarray(0, 16)
      if (!tag(id, nonce).equals(msg.subarray(16))) return
      const proof = Buffer.alloc(18)
      nonce.copy(proof)
      proof.writeUInt16BE(service, 16)
      if (sockets.has(reply)) reply.send(Buffer.concat([proof.subarray(16), tag(id, proof)]), from.port, from.address, () => {})
    })
    const listen = () => {
      if (!sockets.has(socket)) return
      const address = host === loopback ? loopback : process.platform === 'win32' ? '0.0.0.0' : group
      socket.bind(port, address, () => {
        if (!sockets.has(socket)) return
        try {
          if (host !== loopback) socket.addMembership(group, host)
          reply.setTTL(1)
          socket.unref()
          reply.unref()
        } catch { stop() }
      })
    }
    if (socket === reply) listen()
    else reply.on('error', stop).bind(0, host, listen)
  }
  return () => { for (const s of sockets) close(s); sockets.clear() }
}

function lookup(ep: Endpoint, id: string, signal: AbortSignal): Promise<string | undefined> {
  const now = performance.now()
  if (signal.aborted || now - (lastQuery.get(ep) ?? -Infinity) < queryIntervalMs) return Promise.resolve(undefined)
  lastQuery.set(ep, now)
  const nonce = randomBytes(16)
  const request = Buffer.concat([nonce, tag(id, nonce)])
  const links = interfaces(ep)
  return new Promise(resolve => {
    const sockets: Socket[] = []
    const timer = setTimeout(() => finish(), 500)
    const aborted = () => finish()
    function finish(address?: string) {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      for (const s of sockets) close(s)
      sockets.length = 0
      resolve(address)
    }
    signal.addEventListener('abort', aborted, { once: true })
    for (const { host, onLink } of links) {
      const socket = createSocket('udp4')
      sockets.push(socket)
      socket.on('error', () => close(socket))
      socket.on('message', (msg, from) => {
        if (msg.length !== 18 || !onLink(from.address)) return
        const service = msg.readUInt16BE()
        if (service && tag(id, Buffer.concat([nonce, msg.subarray(0, 2)])).equals(msg.subarray(2))) {
          finish(`${from.address}:${service}`)
        }
      })
      socket.bind(0, host, () => {
        if (!sockets.includes(socket)) return
        try {
          if (host !== loopback) {
            socket.setMulticastInterface(host)
            socket.setMulticastTTL(1)
          }
          socket.send(request, port, host === loopback ? loopback : group, () => {})
        } catch { close(socket) }
      })
    }
  })
}

export async function dialDevice(ep: Endpoint, target: IrohTarget, alpn: Uint8Array, signal: AbortSignal): Promise<Connection> {
  signal.throwIfAborted()
  const { endpointId, addresses, relayUrl } = parseIrohTarget(target)
  const { EndpointAddr, EndpointId } = await import('@number0/iroh')
  signal.throwIfAborted()
  const id = EndpointId.fromString(endpointId)
  if (ep.isClosed() || ep.id().equals(id)) throw new Error('Invalid device connection')
  const relay = relayUrl === configuredRelay(ep) ? relayUrl : undefined
  const stop = new AbortController()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000), stop.signal])
  // Native connect cannot be cancelled. Keep the first attempt alive while
  // refreshing stale hints, and dispose of every connection arriving too late.
  return new Promise<Connection>((resolve, reject) => {
    let pending = 0, refreshed = false, lookups = 0
    let timer = setTimeout(refresh, addresses.length ? 750 : 0)
    function finish(error: unknown, conn?: Connection) {
      clearTimeout(timer)
      deadline.removeEventListener('abort', aborted)
      stop.abort()
      if (conn) resolve(conn)
      else reject(error)
    }
    function aborted() { finish(deadline.reason) }
    deadline.addEventListener('abort', aborted, { once: true })
    async function attempt(hints: string[], via?: string) {
      pending++
      try {
        const conn = await ep.connect(new EndpointAddr(id, via, hints), alpn)
        if (deadline.aborted) conn.close(0n, Buffer.from('Superseded'))
        else finish(undefined, conn)
      } catch (error) {
        pending--
        if (!deadline.aborted && refreshed && !pending) finish(error)
      }
    }
    async function refresh() {
      try {
        lookups++
        const found = await lookup(ep, endpointId, deadline)
        if (deadline.aborted) return
        refreshed = true
        if (relay || (found && !addresses.includes(found))) void attempt(found ? [found] : [], relay)
        else if (!pending) finish(new Error('No reachable LAN device'))
        // Main may still be restarting when the first discovery packet arrives.
        // Retry only while the stale direct dial is outstanding. Never start a
        // duplicate relay dial or keep probing after a successful connection.
        else if (!found && lookups < 3) {
          // The 500ms reply window is part of the interval. Adding it twice
          // can push a restored listener past the live client's next retry.
          const elapsed = performance.now() - (lastQuery.get(ep) ?? 0)
          timer = setTimeout(refresh, Math.max(0, queryIntervalMs + 50 - elapsed))
        }
      } catch (error) { if (!deadline.aborted && !pending) finish(error) }
    }
    if (addresses.length) void attempt(addresses)
  })
}
