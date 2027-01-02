import { isLanHttpHost } from '../../src/shared/lan-http.ts'
import { privateRelayUrl } from '../../src/shared/iroh-relay.ts'
import { t } from './i18n.ts'

export interface PhoneTarget { kind: 'iroh'; endpointId: string; addresses: string[]; relayUrl?: string }
export interface IrohPairing { version: 2; target: PhoneTarget; code: string; expiresAt: string }
export type PhonePath = 'direct' | 'relay' | 'connecting' | 'offline'
export interface ShadowIroh {
  discover?(options: { endpointIds: string[] }): Promise<{ endpointIds: string[] }>
  open(options: { target: PhoneTarget; create: boolean; cellular?: boolean }): Promise<{ origin: string; peerId: string; cellular?: boolean }>
  update(options: { target: PhoneTarget }): Promise<void>
  close(): Promise<void>
  residency?(): Promise<{ active: boolean }>
  startResidency?(options: { ms: number }): Promise<{ active: boolean }>
  limitResidency?(options: { ms: number }): Promise<void>
  stopResidency?(): Promise<void>
  addListener?(name: 'residencyStopped', handler: () => void): Promise<{ remove(): Promise<void> }>
  addListener?(name: 'cellularLost', handler: (event: { origin: string }) => void): Promise<{ remove(): Promise<void> }>
  status(): Promise<{ path: PhonePath; peerId?: string }>
}
export function phonePathLabel(path?: PhonePath) {
  return path === 'direct' ? t('Direct') : path === 'relay' ? t('Relay') : path === 'connecting' ? t('Connecting') : t('Offline')
}
export function phonePeer(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}
export function loopbackOrigin(value: unknown): value is string {
  return typeof value === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(value) && Number(value.split(':')[2]) <= 65535
}
function lanAddress(value: unknown) {
  const match = typeof value === 'string' && /^([\d.]+):([1-9]\d{0,4})$/.exec(value)
  if (!match || Number(match[2]) > 65535) return false
  const host = match[1]!
  return isLanHttpHost(host) && !/(?:^|\.)0\d/.test(host) && (!host.startsWith('127.') || host === '127.0.0.1')
}
export function phoneTarget(value: unknown): value is PhoneTarget {
  const target = value as Partial<PhoneTarget> | null
  return !!target && target.kind === 'iroh' && phonePeer(target.endpointId) &&
    Object.keys(target).every(key => ['kind', 'endpointId', 'addresses', 'relayUrl'].includes(key)) &&
    Array.isArray(target.addresses) && target.addresses.length <= 8 && target.addresses.every(lanAddress) &&
    new Set(target.addresses).size === target.addresses.length &&
    (Object.hasOwn(target, 'relayUrl') ? !!privateRelayUrl(target.relayUrl, { phone: true }) : target.addresses.length > 0)
}
export function encryptedPairing(value: unknown): value is IrohPairing {
  const data = value as Partial<IrohPairing> | null
  return !!data && Object.keys(data).length === 4 && data.version === 2 && phoneTarget(data.target) &&
    data.target.addresses.length > 0 && typeof data.code === 'string' && /^(?:[a-f\d]+-)*[a-f\d]+$/i.test(data.code) &&
    data.code.replaceAll('-', '').length === 24 && typeof data.expiresAt === 'string' && Number.isFinite(Date.parse(data.expiresAt))
}

// The chat application also uses its API base to partition local drafts and
// preferences. Never key those by a recycled port or expose the raw pin there.
export async function phoneAppOrigin(target: PhoneTarget) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(target.endpointId))
  const scope = Array.from(new Uint8Array(hash, 0, 16), byte => byte.toString(16).padStart(2, '0')).join('')
  return `https://${scope}.shadow-phone.invalid`
}
