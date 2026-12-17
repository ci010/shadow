import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect, createServer, type TLSSocket } from 'node:tls'
import { z } from 'zod'
import { isPrivateLanAddress } from '../gateway/private-lan.ts'
import { validateParts, type InboxPart, type InboxStore } from './store.ts'

// One length-prefixed request and response per authenticated connection.
// No HTTP, redirects, proxy routing, file lookup or remote execution on this port.
const tlsOptions = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'ECDHE-PSK-CHACHA20-POLY1305' } as const
const maxFrame = 24 * 1024 * 1024
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const receipt = z.object({ delivered: z.literal(true), threadId: digest, messageId: z.string().uuid() }).strict()
const delivery = z.object({
  session: digest,
  parts: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string().max(65536) }).strict(),
    z.object({ type: z.literal('file'), name: z.string().max(255), data: z.string() }).strict(),
  ])).max(64),
}).strict()
const config = z.object({
  listen: z.string().optional(),
  peers: z.array(z.object({ address: z.string(), key: digest, name: z.string().trim().min(1).max(100).optional() }).strict()).max(128),
}).strict()

function endpoint(address: string) {
  const m = /^(\d+\.\d+\.\d+\.\d+):([1-9]\d{0,4})$/.exec(address)
  if (!m || (!isPrivateLanAddress(m[1]) && m[1] !== '127.0.0.1') || Number(m[2]) > 65535) throw new Error('Expected private LAN IPv4:port for Inbox')
  return { host: m[1], port: Number(m[2]) }
}

function writeFrame(socket: TLSSocket, data: unknown) {
  const body = Buffer.from(JSON.stringify(data))
  if (body.length > maxFrame) throw new Error('Inbox message too large')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  socket.write(header)
  socket.write(body)
}

async function readFrame(socket: TLSSocket, limit: number): Promise<unknown> {
  const header = Buffer.alloc(4)
  let offset = 0, body: Buffer | undefined
  for await (let chunk of socket.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    if (!body) {
      const n = chunk.copy(header, offset)
      offset += n
      if (offset < 4) continue
      const size = header.readUInt32BE()
      if (!size || size > limit) throw new Error('Invalid Inbox frame')
      body = Buffer.alloc(size)
      offset = 0
      chunk = chunk.subarray(n)
    }
    if (chunk.length + offset > body.length) throw new Error('Unexpected Inbox frame data')
    offset += chunk.copy(body, offset)
    if (offset === body.length) return JSON.parse(body.toString())
  }
  throw new Error('Inbox connection closed without a complete frame')
}

type Peer = { host: string; port: number; identity: string; psk: Buffer; name: string }
const targets = new Map<string, Peer>()
function resolvePeer(target: string) {
  const peer = targets.get(target)
  if (!peer) throw new Error('Unknown Inbox target. Configure shadow:<private IPv4>:<port> in devices/inbox.v1.json on the host.')
  return peer
}
export function assertInboxTarget(target: string) { resolvePeer(target) }

let listening: string | undefined
export function inboxListenAddress() { return listening }
export function inboxPeers() { return [...targets.keys()].map(target => target.slice('shadow:'.length)) }

export async function requestExposure(host: string, query: unknown, signal?: AbortSignal) {
  const peer = resolvePeer(`shadow:${host}`)
  try { return await exchange(peer, { expose: query }, maxFrame, signal) }
  catch {
    signal?.throwIfAborted()
    throw new Error('Shadow offline or exposed resource unavailable')
  }
}

export async function sendInbox(target: string, sourceSessionId: string, parts: InboxPart[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  const peer = resolvePeer(target)
  validateParts(parts)
  const request = { session: hash(sourceSessionId), parts: parts.map(part => part.type === 'text' ? part :
    { ...part, data: Buffer.from(part.data).toString('base64') }) }
  try { return receipt.parse(await exchange(peer, request, 1024, signal)) }
  catch {
    signal?.throwIfAborted()
    throw new Error('Inbox delivery unconfirmed. Check peer address, pairing and availability before retrying.')
  }
}

async function exchange(peer: Peer, request: unknown, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const socket = connect({ ...tlsOptions, host: peer.host, port: peer.port,
    pskCallback: () => ({ psk: peer.psk, identity: peer.identity }),
    // The only negotiated suite authenticates both ends with the paired key, not X.509.
    checkServerIdentity: () => undefined,
  })
  const abort = () => socket.destroy()
  const timer = setTimeout(abort, 30000)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    socket.once('secureConnect', () => {
      try {
        writeFrame(socket, request)
      } catch { socket.destroy(new Error('Inbox serialization failed')) }
    })
    return await readFrame(socket, limit)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    socket.destroy()
  }
}

export async function startInboxTransport(path: string, store: InboxStore,
  expose?: (input: unknown) => Promise<import('./expose.ts').ExposeResult>) {
  let raw: string
  try { raw = await readFile(path, 'utf8') }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return () => {}; throw e }
  const settings = config.parse(JSON.parse(raw))
  const paired = new Map<string, Peer>()
  const routes = new Map<string, Peer>()
  for (const { address, key, name } of settings.peers) {
    const endpointInfo = endpoint(address)
    const identity = hash(`shadow-inbox-v1:${key}`)
    const target = `shadow:${address}`
    if (paired.has(identity) || routes.has(target)) throw new Error('Duplicate Inbox peer')
    const peer = { ...endpointInfo, identity, psk: Buffer.from(key, 'hex'), name: name ?? endpointInfo.host }
    paired.set(identity, peer)
    routes.set(target, peer)
  }
  const authenticated = new WeakMap<TLSSocket, Peer>()
  const server = createServer({ ...tlsOptions, handshakeTimeout: 5000,
    pskCallback(socket, identity) {
      const peer = paired.get(identity)
      if (!peer || peer.host !== socket.remoteAddress) return null
      authenticated.set(socket, peer)
      return peer.psk
    },
  }, socket => {
    const peer = authenticated.get(socket)
    if (!peer) return socket.destroy()
    socket.on('error', () => socket.destroy())
    const timer = setTimeout(() => socket.destroy(), 30000)
    socket.once('close', () => clearTimeout(timer))
    void readFrame(socket, maxFrame).then(async value => {
      if (expose && value && typeof value === 'object' && Object.keys(value).length === 1 && Object.hasOwn(value, 'expose')) {
        const response = await expose((value as { expose: unknown }).expose)
        if (socket.destroyed) return
        writeFrame(socket, response.op === 'attachment' ? { ...response, data: Buffer.from(response.data).toString('base64') } : response)
        socket.end()
        return
      }
      const { session, parts } = delivery.parse(value)
      const result = store.append(peer.identity, session, peer.name, parts.map(part => {
        if (part.type === 'text') return part
        const data = Buffer.from(part.data, 'base64')
        if (data.toString('base64') !== part.data) throw new Error('Invalid Inbox data')
        return { ...part, data }
      }))
      writeFrame(socket, result)
      socket.end()
    }).catch(() => socket.destroy())
  })
  server.maxConnections = 8
  const sockets = new Set<import('node:net').Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  if (settings.listen) {
    const bind = endpoint(settings.listen)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(bind, () => { server.off('error', reject); resolve() })
    })
    server.on('error', () => console.error('[inbox] Listener error'))
  }
  if (settings.listen) listening = settings.listen
  for (const [target, peer] of routes) targets.set(target, peer)
  return async () => {
    if (settings.listen === listening) listening = undefined
    for (const target of routes.keys()) targets.delete(target)
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  }
}
