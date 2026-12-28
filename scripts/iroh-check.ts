// Explicit operator probe. Never synchronize the permanent allow-list or open a Shadow workspace.
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { EndpointAddr, SecretKey, type Endpoint } from '@number0/iroh'
import { hashTicket, redeemRelayTicket, relayAdmin, relayOrigin } from '../src/network/iroh/admission.ts'
import { openLoopbackEndpointForTest, openPrivateEndpoint, SHADOW_ALPN } from '../src/network/iroh/endpoint.ts'

let stage = 'arguments'
async function check(args: string[]) {
  const local = args.length === 1 && args[0] === '--local'
  if (!local && (args.length !== 2 || !process.env.SHADOW_RELAY_ADMIN_FILE || args[0] !== '--relay')) {
    console.error('Use --local, or --relay https://relay.example.org (optional :9443) with SHADOW_RELAY_ADMIN_FILE set.')
    process.exitCode = 2
    return
  }
  const relayUrl = local ? null : relayOrigin(args[1])
  stage = 'read management credential'
  const admin = relayUrl ? relayAdmin(relayUrl, (await readFile(process.env.SHADOW_RELAY_ADMIN_FILE!, 'utf8')).trim()) : null
  const endpoints: Endpoint[] = []
  const tickets: string[] = []
  const deadline = AbortSignal.timeout(30_000)
  async function wait<T>(promise: Promise<T>) {
    const stopped = Promise.withResolvers<never>()
    const timeout = () => stopped.reject(new Error('Probe timed out'))
    deadline.addEventListener('abort', timeout, { once: true })
    if (deadline.aborted) timeout()
    try { return await Promise.race([promise, stopped.promise]) }
    finally { deadline.removeEventListener('abort', timeout) }
  }
  async function open(accept: boolean) {
    const key = SecretKey.generate()
    const options = { secretKey: key.toBytes(), accept, signal: deadline }
    if (relayUrl && admin) {
      stage = 'reserve temporary ticket'
      const ticket = randomBytes(32).toString('base64url')
      tickets.push(hashTicket(ticket))
      await admin.reserve(ticket, Date.now() + 60_000, deadline)
      stage = 'redeem temporary ticket'
      await redeemRelayTicket(relayUrl, ticket, key, deadline)
    }
    stage = 'bind private endpoint'
    const ep = await (relayUrl ? openPrivateEndpoint({ ...options, relayUrl }) : openLoopbackEndpointForTest(options))
    endpoints.push(ep)
    if (relayUrl) {
      stage = 'join private relay'
      await wait(ep.online())
      if (!ep.homeRelayStatus().some(r => r.isConnected && new URL(r.url).origin === relayUrl)) {
        throw new Error('Relay unavailable')
      }
    }
    return ep
  }
  try {
    const main = await open(true), child = await open(false)
    stage = 'dial by endpoint identity'
    const target = relayUrl ? new EndpointAddr(main.id(), relayUrl) : main.addr()
    const [outgoing, incoming] = await wait(Promise.all([
      child.connect(target, SHADOW_ALPN), (async () => {
        const next = await main.acceptNext()
        if (!next) throw new Error('Listener closed')
        return (await next.accept()).connect()
      })(),
    ]))
    if (!outgoing.remoteId().equals(main.id()) || !incoming.remoteId().equals(child.id())) throw new Error('Unexpected peer')
    stage = 'round trip'
    const nonce = randomBytes(32)
    const stream = await wait(outgoing.openBi())
    const send = stream.send
    await wait(send.writeAll(nonce))
    await wait(send.finish())
    const peer = await wait(incoming.acceptBi())
    const reply = peer.send
    await wait(reply.writeAll(await wait(peer.recv.readToEnd(32))))
    await wait(reply.finish())
    if (!nonce.equals(await wait(stream.recv.readToEnd(32)))) throw new Error('Probe response mismatch')
    const path = outgoing.paths().find(p => p.isSelected)
    console.log(JSON.stringify({ mode: local ? 'loopback' : 'private-relay', roundTrip: true,
      path: path?.isIp ? 'direct' : path?.isRelay ? 'relay' : 'unknown', rttMs: path?.rttMs }))
    outgoing.close(0n, new Uint8Array())
  } finally {
    const results = await Promise.allSettled([
      ...endpoints.map(ep => ep.close()),
      ...tickets.map(hash => admin!.cancel(hash, AbortSignal.timeout(8000))),
    ])
    if (results.some(r => r.status === 'rejected')) {
      console.error('Probe cleanup incomplete. Check relay availability; temporary admissions expire automatically.')
      process.exitCode = 1
    }
  }
}

check(process.argv.slice(2)).catch(() => {
  console.error(`Iroh check failed at: ${stage}`)
  process.exitCode = 1
})
