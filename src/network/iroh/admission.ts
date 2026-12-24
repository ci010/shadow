import { createHash } from 'node:crypto'
import type { SecretKey } from '@number0/iroh'
import type { PinPairingOfferV1 } from '../../cluster/pin-pairing.ts'
import { isClusterIdentifier } from '../../cluster/contracts.ts'

const prefix = 'shadow-child:v2:'
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const endpointPattern = /^[a-f0-9]{64}$/

export interface IrohInvitation {
  version: 2
  offerId: string
  pin: string
  expiresAt: string
  transport: { kind: 'iroh'; endpointId: string; relayUrl: string; admissionTicket: string }
}

/** The management service always uses the relay host's separate HTTPS port.
 * Never take an admin destination from a Child request or an invitation. */
export function relayOrigin(address: string): string {
  const url = new URL(address)
  if (url.protocol !== 'https:' || url.port || (address !== url.origin && address !== url.origin + '/')) {
    throw new Error('Expected a canonical https://relay-host origin on port 443')
  }
  return url.origin
}

function exact(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value, k))
}

export function parseIrohInvitation(text: string, now = Date.now()): IrohInvitation {
  const invalid = new Error('Invalid Iroh device invitation')
  if (text.length > 4096 || !text.startsWith(prefix)) throw invalid
  let value: unknown
  try {
    const encoded = text.slice(prefix.length)
    const bytes = Buffer.from(encoded, 'base64url')
    if (bytes.toString('base64url') !== encoded) throw invalid
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch { throw invalid }
  if (!exact(value, ['version', 'offerId', 'pin', 'expiresAt', 'transport']) || value.version !== 2 ||
    !isClusterIdentifier(value.offerId) || typeof value.pin !== 'string' || !/^\d{6}$/.test(value.pin) ||
    typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))) throw invalid
  const t = value.transport
  if (!exact(t, ['kind', 'endpointId', 'relayUrl', 'admissionTicket']) || t.kind !== 'iroh' ||
    typeof t.endpointId !== 'string' || !endpointPattern.test(t.endpointId) || typeof t.relayUrl !== 'string' ||
    typeof t.admissionTicket !== 'string' || !tokenPattern.test(t.admissionTicket)) throw invalid
  let relayUrl: string
  try { relayUrl = relayOrigin(t.relayUrl) } catch { throw invalid }
  if (Date.parse(value.expiresAt) <= now) throw new Error('Iroh device invitation expired')
  return { version: 2, offerId: value.offerId, pin: value.pin, expiresAt: value.expiresAt,
    transport: { kind: 'iroh', relayUrl, endpointId: t.endpointId, admissionTicket: t.admissionTicket } }
}

export function hashTicket(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex')
}

export type RelayFetch = (url: string, init: RequestInit) => Promise<Response>

export class RelayRevisionConflict extends Error {
  constructor() { super('Relay snapshot conflict: check the Main journal and relay backup before retrying') }
}

async function post(origin: string, action: string, data: object, signal: AbortSignal, send: RelayFetch, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const url = new URL(relayOrigin(origin))
  url.port = '8443'
  url.pathname = `/v1/${action}`
  const response = await send(url.href, { method: 'POST', headers, body: JSON.stringify(data), redirect: 'error',
    credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) })
  const reader = response.body?.getReader()
  try {
    if (response.status === 409 && action === 'sync') throw new RelayRevisionConflict()
    if (response.status !== 200 || !reader) throw new Error(`Relay ${action} failed (HTTP ${response.status})`)
    let length = 0
    const chunks: Uint8Array[] = []
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.byteLength
      if (length > 1024) throw new Error('Oversized Relay Auth response')
      chunks.push(chunk.value)
    }
    let result: unknown
    try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { result = null }
    if (!exact(result, ['ok']) || result.ok !== true) throw new Error('Unexpected Relay Auth response')
  } finally { await reader?.cancel().catch(() => {}) }
}

/** Only Main constructs this capability. No admin material enters encoded invitations. */
export function relayAdmin(address: string, token: string, send: RelayFetch = fetch) {
  const origin = relayOrigin(address)
  if (!/^[\x21-\x7e]{32,1024}$/.test(token)) throw new Error('Invalid Relay Auth administrator credential')
  const reserve = (ticket: string, expiresAt: number, signal: AbortSignal) =>
    post(origin, 'tickets', { ticketHash: hashTicket(ticket), expiresAt }, signal, send, token)
  return {
    reserve,
    async invite(offer: PinPairingOfferV1, endpointId: string, ticket: string, signal: AbortSignal) {
      const transport = { kind: 'iroh' as const, endpointId, relayUrl: origin, admissionTicket: ticket }
      const invitation: IrohInvitation = { version: 2, offerId: offer.offerId, pin: offer.pin, expiresAt: offer.expiresAt, transport }
      const text = prefix + Buffer.from(JSON.stringify(invitation)).toString('base64url')
      parseIrohInvitation(text)
      await reserve(ticket, Date.parse(offer.expiresAt), signal)
      return text
    },
    sync: (revision: number, endpoints: string[], signal: AbortSignal) => post(origin, 'sync', { revision, endpoints }, signal, send, token),
    cancel: (ticketHash: string, signal: AbortSignal) => post(origin, 'cancel', { ticketHash }, signal, send, token),
  }
}

/** Child can prove its network identity before binding to a relay. This grants no Shadow permissions. */
export async function redeemInvitation(text: string, key: SecretKey, signal: AbortSignal, send: RelayFetch = fetch) {
  const invitation = parseIrohInvitation(text)
  const { admissionTicket: ticket, relayUrl, endpointId: mainId } = invitation.transport
  const endpointId = key.public().toString()
  if (endpointId === mainId) throw new Error('Cannot join this endpoint to itself')
  await redeemRelayTicket(relayUrl, ticket, key, signal, send)
  return invitation
}

export async function redeemRelayTicket(relayUrl: string, ticket: string, key: SecretKey, signal: AbortSignal, send: RelayFetch = fetch) {
  const endpointId = key.public().toString()
  const bytes = Buffer.from(`shadow-relay-admit-v1\n${ticket}\n${endpointId}`)
  const signature = Buffer.from(key.sign(bytes).toBytes()).toString('base64url')
  const proof = { ticket, endpointId, signature }
  try {
    await post(relayUrl, 'redeem', proof, signal, send)
  } catch (error) {
    // A lost reply must not strand a device. A receipt can only confirm the
    // original endpoint's still-live grant, never renew it or redeem again.
    signal.throwIfAborted()
    try { await post(relayUrl, 'receipt', proof, signal, send) } catch { throw error }
  }
}
