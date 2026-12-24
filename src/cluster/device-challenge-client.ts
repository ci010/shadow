import {
  createDeviceChallengeProof,
  type DeviceChallengeV1,
  encodeDeviceChallengeProtocol,
} from './device-challenge.ts'
import type { DeviceCredentialProof, ResolvedDeviceCredential } from './device-credentials.ts'
import { DEVICE_UI_SESSION, DEVICE_UI_SESSION_CHALLENGE } from './direct-device-ui.ts'
import type { DeviceAuthenticationV1 } from './registry.ts'

export type ChallengeFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export class DeviceApprovalUnavailableError extends Error {}

/** Shared by the desktop backend, route recovery and explicit transport upgrade. */
export async function requestDeviceUiGrant(base: string, credential: ResolvedDeviceCredential, signal: AbortSignal, send: ChallengeFetch = fetch) {
  const proof = await requestDeviceChallengeProtocol(base, credential.authentication, credential.proof, send, signal, DEVICE_UI_SESSION_CHALLENGE)
  const endpoint = new URL(base)
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + DEVICE_UI_SESSION
  const response = await send(endpoint, { method: 'POST', redirect: 'error', signal,
    headers: { 'X-Shadow-Device-Proof': proof } })
  if (!response.ok) { await response.body?.cancel(); return null }
  const value = await response.json() as { version?: unknown; token?: unknown; expiresAt?: unknown }
  if (value?.version !== 1 || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= Date.now() || value.expiresAt > Date.now() + 31 * 60_000) return null
  return { token: value.token, expiresAt: value.expiresAt }
}

export class DeviceChallengeRequestError extends Error {
  constructor(readonly status: number) {
    super(`Main challenge request failed with status ${status}`)
  }
}

export async function requestDeviceChallengeProtocol(
  endpoint: string,
  authentication: DeviceAuthenticationV1,
  proof: DeviceCredentialProof,
  fetchChallenge: ChallengeFetch = fetch,
  signal?: AbortSignal,
  challengePath = '/cluster/v1/challenges',
): Promise<string> {
  const url = new URL(endpoint)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('Main endpoint must use http or https')
  }
  const basePath = url.pathname.replace(/\/+$/, '')
  url.pathname = `${basePath}${challengePath}`
  url.search = ''
  url.hash = ''
  const response = await fetchChallenge(url, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 1, ...authentication }),
    signal,
  })
  if (!response.ok) {
    if (response.status === 404) {
      const body = await response.json().catch(() => null)
      if (body?.error === 'credential_not_available') throw new DeviceApprovalUnavailableError('Main approval is unavailable for this credential')
    }
    throw new DeviceChallengeRequestError(response.status)
  }
  const challenge = parseChallenge(await response.json())
  if (
    challenge.deviceId !== authentication.deviceId ||
    challenge.nodeId !== authentication.nodeId ||
    challenge.credentialId !== authentication.credentialId
  ) {
    throw new Error(
      'Main challenge identity does not match the Child credential',
    )
  }
  return encodeDeviceChallengeProtocol(
    await createDeviceChallengeProof(challenge, proof),
  )
}

function parseChallenge(value: unknown): DeviceChallengeV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Main challenge response is invalid')
  }
  const candidate = value as Record<string, unknown>
  const fields = [
    'version',
    'challengeId',
    'deviceId',
    'nodeId',
    'credentialId',
    'audience',
    'nonce',
    'expiresAt',
  ]
  if (
    candidate.version !== 1 ||
    Object.keys(candidate).length !== fields.length ||
    fields.slice(1).some((field) =>
      typeof candidate[field] !== 'string' || candidate[field] === ''
    )
  ) throw new TypeError('Main challenge response is invalid')
  return candidate as unknown as DeviceChallengeV1
}
