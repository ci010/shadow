import { createHash } from 'node:crypto'
import type { Connection, Endpoint } from '@number0/iroh'
import { presentPinPairing, type PinPairingClientOptions } from '../../cluster/pin-pairing-client.ts'
import { SHADOW_ALPN } from './endpoint.ts'
import type { DeviceController } from './controller.ts'
import type { IrohInvitation } from './admission.ts'

// One bounded bidirectional stream, one presentation. No peer-selected URL, host,
// HTTP headers or methods. An unapproved endpoint never gets a general proxy.
const path = '/pair/v1/present'
const binding = 'X-Shadow-Iroh-Binding'
const tag = 'shadow/pair/1'
const limit = 8192
const encode = (value: object) => Buffer.from(JSON.stringify(value))
function decode(bytes: Uint8Array): Record<string, unknown> {
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid pairing message')
  return data as Record<string, unknown>
}

function guard(connection: Connection, signal: AbortSignal) {
  const close = () => connection.close(1n, Buffer.from('Pairing stopped'))
  if (signal.aborted || !Buffer.from(connection.alpn()).equals(SHADOW_ALPN)) {
    close()
    throw new Error('Unexpected pairing connection')
  }
  signal.addEventListener('abort', close, { once: true })
  return () => signal.removeEventListener('abort', close)
}

export async function receivePresentation(connection: Connection, controller: DeviceController,
  dispatch: (req: Request) => Response | Promise<Response>, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const release = guard(connection, deadline)
  try {
    const stream = await connection.acceptBi()
    const data = decode(await stream.recv.readToEnd(limit))
    if (data.tag !== tag || typeof data.body !== 'string' || typeof data.binding !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(data.binding) || Object.keys(data).length !== 3) throw new Error('Invalid pairing frame')
    const request = new Request(`https://shadow.invalid${path}`, { method: 'POST', body: data.body,
      headers: { 'Content-Type': 'application/json', [binding]: data.binding }, signal: deadline })
    controller.attestPresentation(request, connection)
    const response = await dispatch(request)
    const status = response.status
    const result = status === 202 ? { status, body: await response.text() } : { status, body: '{}' }
    if (status !== 202) await response.body?.cancel()
    const send = stream.send
    await send.writeAll(encode(result))
    await send.finish()
  } catch (error) {
    connection.close(1n, Buffer.from('Invalid pairing request'))
    throw error
  } finally { release() }
}

type PairingOptions = Pick<PinPairingClientOptions, 'localNodeId' | 'displayName' | 'credentialProvider' |
  'referenceStore' | 'existingReference' | 'idFactory'>

export async function submitPresentation(endpoint: Endpoint, connection: Connection,
  invitation: IrohInvitation, options: PairingOptions, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const release = guard(connection, deadline)
  try {
    const main = invitation.transport.endpointId
    if (connection.remoteId().toString() !== main || Date.parse(invitation.expiresAt) <= Date.now()) {
      throw new Error('Wrong Main or expired invitation')
    }
    // Mirror child-pairing-cli's stable device/pending/credential identifiers so
    // retrying a lost 202 uses the same protected Shadow key and pending record.
    let index = options.existingReference ? 1 : 0
    const idFactory = options.idFactory ?? (() => createHash('sha256')
      .update(`${options.localNodeId}:desktop-pair:${index++}`).digest('hex'))
    return await presentPinPairing({ ...options, idFactory, endpoint: `https://${main.slice(0, 32)}.${main.slice(32)}.invalid`,
      signal: deadline, offerId: invitation.offerId, pin: invitation.pin, irohEndpointId: endpoint.id().toString(),
      fetchPairing: async (_, init) => {
        const bytes = encode({ tag, binding: new Headers(init?.headers).get(binding), body: init?.body })
        if (bytes.length > limit) throw new Error('Pairing frame too large')
        const stream = await connection.openBi()
        const send = stream.send
        await send.writeAll(bytes)
        await send.finish()
        const response = decode(await stream.recv.readToEnd(limit))
        if (typeof response.status !== 'number' || typeof response.body !== 'string') throw new Error('Invalid pairing result')
        return new Response(response.body, { status: response.status })
      },
    })
  } finally {
    release()
    connection.close(0n, Buffer.from('Pairing complete'))
  }
}
