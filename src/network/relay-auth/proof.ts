import { createHash, createPublicKey, verify } from 'node:crypto'

export function isHex32(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

// RFC 8032 compresses y in little endian with the sign of x in bit 255.
// Reject noncanonical y and all small-order points (both signs), including
// invalid negative-zero encodings. Order-8 y values: libsodium ref10 blacklist.
const smallOrderY = new Set([
  '00'.repeat(32),
  '01' + '00'.repeat(31),
  'ec' + 'ff'.repeat(30) + '7f',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
])
const fieldModulus = Buffer.from('7f' + 'ff'.repeat(30) + 'ed', 'hex')

export function isEndpoint(value: unknown): value is string {
  if (!isHex32(value)) return false
  const y = Buffer.from(value, 'hex')
  y[31] &= 0x7f
  return !smallOrderY.has(y.toString('hex')) && y.reverse().compare(fieldModulus) < 0
}

function decode(value: unknown, size: number) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 8 / 6)) return
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.length === size && bytes.toString('base64url') === value) return bytes
}

// The Node Ed25519 verifier handles point decoding and signature validation.
// No separate prime-subgroup membership test. Admin snapshots are identifiers,
// not proofs of possession; iroh itself authenticates the connecting peer.
export function verifyTicket(ticket: unknown, endpointId: string, signature: unknown) {
  const sig = decode(signature, 64)
  if (!sig || !decode(ticket, 32) || typeof ticket !== 'string') return
  const key = createPublicKey({
    format: 'der', type: 'spki',
    key: Buffer.from(`302a300506032b6570032100${endpointId}`, 'hex'), // RFC 8410
  })
  const message = Buffer.from(`shadow-relay-admit-v1\n${ticket}\n${endpointId}`)
  if (verify(null, message, key, sig)) return createHash('sha256').update(ticket).digest('hex')
}
