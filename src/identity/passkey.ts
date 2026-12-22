import { isIP } from 'node:net'
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { decodeClientDataJSON } from '@simplewebauthn/server/helpers'

/** Binary credential material and opaque WebAuthn user handle are base64url. */
export type Key = { id: string; publicKey: string; counter: number; userHandle: string }

type Pending = {
  user: string
  operation: 'register' | 'login'
  expires: number
  ids: Set<string>
  userHandle?: string
}
const timeout = 120_000
const maxPending = 1024

function relyingParty(origin: string): URL | undefined {
  const url = URL.parse(origin)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return
  const host = url.hostname
  if (isIP(host) || host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return
  return url
}

export class Passkeys {
  readonly enabled: boolean
  private readonly rp?: URL
  private readonly pending = new Map<string, Pending>()

  constructor(origin: string) {
    this.rp = relyingParty(origin)
    this.enabled = !!this.rp
  }

  private party() {
    if (!this.rp) throw new Error('Passkeys require an HTTPS DNS origin')
    return this.rp
  }

  private remember(challenge: string, user: string, operation: Pending['operation'], existing: Key[], userHandle?: string) {
    if (this.pending.size >= maxPending) this.pending.delete(this.pending.keys().next().value!)
    this.pending.set(challenge, {
      user, operation, expires: Date.now() + timeout, ids: new Set(existing.map(key => key.id)), userHandle,
    })
  }

  private consume(user: string, operation: Pending['operation'], response: unknown) {
    const rp = this.party()
    const data = (response as { response?: { clientDataJSON?: unknown } } | null)?.response?.clientDataJSON
    if (typeof data !== 'string') throw new Error('Missing WebAuthn client data')
    const { challenge, crossOrigin } = decodeClientDataJSON(data)
    const pending = this.pending.get(challenge)
    // Claim before any asynchronous verification, including attempts that fail UV or signature checks.
    this.pending.delete(challenge)
    if (!pending || pending.user !== user || pending.operation !== operation || pending.expires <= Date.now()) {
      throw new Error('Invalid or expired WebAuthn challenge')
    }
    if (crossOrigin) throw new Error('Cross-origin WebAuthn is not supported')
    const checks = {
      expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.hostname, requireUserVerification: true,
    }
    return { pending, checks }
  }

  async registerOptions(user: string, existing: Key[], scope = user) {
    const options = await generateRegistrationOptions({
      rpName: 'Shadow', rpID: this.party().hostname, userName: user, timeout,
      // Let the library generate a random handle for the first credential, never encode the username.
      userID: existing.length ? Buffer.from(existing[0].userHandle, 'base64url') : undefined,
      excludeCredentials: existing.map(({ id }) => ({ id })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    })
    this.remember(options.challenge, scope, 'register', existing, options.user.id)
    return options
  }

  async register(user: string, response: unknown): Promise<Key> {
    const { pending, checks } = this.consume(user, 'register', response)
    const registration = response as RegistrationResponseJSON
    const result = await verifyRegistrationResponse({ response: registration, ...checks })
    if (!result.verified || !pending.userHandle) throw new Error('Passkey registration failed')
    const { id, publicKey, counter } = result.registrationInfo.credential
    if (registration.id !== id || pending.ids.has(id)) throw new Error('Invalid or duplicate passkey ID')
    return { id, publicKey: Buffer.from(publicKey).toString('base64url'), counter, userHandle: pending.userHandle }
  }

  async loginOptions(user: string, existing: Key[]) {
    if (!existing.length) throw new Error('No registered passkey')
    const options = await generateAuthenticationOptions({
      rpID: this.party().hostname, timeout, userVerification: 'required',
      allowCredentials: existing.map(({ id }) => ({ id })),
    })
    this.remember(options.challenge, user, 'login', existing)
    return options
  }

  async login(user: string, response: unknown, existing: Key[]): Promise<Key> {
    const { pending, checks } = this.consume(user, 'login', response)
    const assertion = response as AuthenticationResponseJSON
    const key = existing.find(key => key.id === assertion.id)
    if (!key || !pending.ids.has(key.id)) throw new Error('Unknown passkey')
    const handle = assertion.response.userHandle
    if (handle != null && handle !== key.userHandle) throw new Error('Invalid passkey user handle')
    const result = await verifyAuthenticationResponse({
      response: assertion, ...checks,
      credential: { id: key.id, publicKey: Buffer.from(key.publicKey, 'base64url'), counter: key.counter },
    })
    if (!result.verified) throw new Error('Passkey authentication failed')
    return { ...key, counter: result.authenticationInfo.newCounter }
  }
}
