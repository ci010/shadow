import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeChildInvitation, encodeChildInvitation } from './device-pairing-invitation.ts'

const invitation = { version: 1 as const, offerId: 'offer-1', pin: '000012', expiresAt: '2030-01-01T00:00:00.000Z' }
const endpoint = 'http://192.168.1.12:3124'
const now = Date.parse('2029-01-01')

test('one copied Child invitation preserves endpoint, offer, leading-zero PIN and expiry', () => {
  const encoded = encodeChildInvitation(endpoint, invitation)
  assert.deepEqual(decodeChildInvitation(` \n${encoded}\n `, now), { ...invitation, endpoint })
  assert.ok(!encoded.startsWith('http'), 'Invitation must not act as a navigable web URL')
})

test('expired invitations are rejected at the boundary with actionable feedback', () => {
  assert.throws(() => decodeChildInvitation(encodeChildInvitation(endpoint, invitation), Date.parse(invitation.expiresAt)), /expired.*new invitation/)
})

test('malformed and unsafe invitations fail without reflecting secrets', () => {
  const wrap = (value: unknown) => 'shadow-child:v1:' + btoa(JSON.stringify(value))
  for (const input of [
    '', 'https://example.com', 'shadow-child:v2:abc', 'shadow-child:v1:!bad!',
    'shadow-child:v1:' + 'a'.repeat(4096), wrap(null),
    wrap({ ...invitation, endpoint, version: 2 }),
    wrap({ ...invitation, endpoint, pin: '12' }),
    wrap({ ...invitation, endpoint, expiresAt: 'not-a-date' }),
    wrap({ ...invitation, endpoint, offerId: 'invalid id' }),
    ...['file:///tmp/', 'javascript:alert(1)', 'http://user:secret@host', 'http://host/path',
      'http://host/?pin=000012', 'http://host/#000012'].map(endpoint => wrap({ ...invitation, endpoint })),
  ]) {
    assert.throws(() => decodeChildInvitation(input, now), error =>
      error instanceof Error && error.message === 'Invalid Child invitation. Ask the sender for the complete invitation.')
  }
})

test('unsupported invitation fields cannot silently become device-only invitations', () => {
  for (const member of [null, { kind: 'new' }, { kind: 'existing', user: 'test' }]) {
    const extended = { ...invitation, member }
    assert.throws(() => encodeChildInvitation(endpoint, extended), /Invalid Child invitation/)
    const encoded = 'shadow-child:v1:' + btoa(JSON.stringify({ ...invitation, endpoint, member }))
    assert.throws(() => decodeChildInvitation(encoded, now), /Invalid Child invitation/)
  }
})

const lan = { kind: 'iroh', endpointId: 'a'.repeat(64), addresses: ['192.168.1.12:4321'] }
const remote = { kind: 'iroh', endpointId: lan.endpointId, relayUrl: 'https://relay.example.com', admissionTicket: 'A'.repeat(43) }
function envelope(transport: object) {
  return 'shadow-child:v2:' + Buffer.from(JSON.stringify({ ...invitation, version: 2, transport })).toString('base64url')
}

test('encrypted invitations expose the Main identity, not the admission ticket', () => {
  for (const transport of [lan, remote, { ...lan, ...remote }, { ...remote, relayUrl: remote.relayUrl + ':9443' }]) {
    assert.deepEqual(decodeChildInvitation(envelope(transport), now), {
      ...invitation, version: 2, endpoint: `iroh://${lan.endpointId}`, relayUrl: 'relayUrl' in transport ? transport.relayUrl : undefined,
    })
  }
  assert.throws(() => decodeChildInvitation(envelope(lan), Date.parse(invitation.expiresAt)), /expired/)
})

test('encrypted invitations reject invalid targets, relay credentials, malformed envelopes and unknown fields', () => {
  for (const transport of [
    { ...lan, addresses: [] }, { ...lan, addresses: ['8.8.8.8:80'] }, { ...lan, addresses: ['10.0.0.1:65536'] },
    { ...lan, endpointId: lan.endpointId.toUpperCase() }, { ...lan, adminToken: 'secret' }, { ...lan, relayUrl: remote.relayUrl },
    { ...lan, admissionTicket: remote.admissionTicket }, { ...remote, admissionTicket: 'secret' },
    ...[':8443', ':9444', ':9443/path', ':9443?x', ':09443'].map(suffix => ({ ...remote, relayUrl: remote.relayUrl + suffix })),
    { ...remote, relayUrl: 'https://user:secret@relay.example.com' }, { ...remote, relayUrl: 'http://relay.example.com' },
  ]) assert.throws(() => decodeChildInvitation(envelope(transport), now), /Invalid Child invitation/)
  assert.throws(() => decodeChildInvitation(envelope(lan) + '=', now), /Invalid Child invitation/)
})
