import { isLocalDeviceAddress, parseDeviceInvitation } from './components/device-administration.ts'
import { t } from './i18n.ts'

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const endpoint = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)

export function relayOrigin(address: unknown): string | undefined {
  if (typeof address !== 'string') return
  try {
    const url = new URL(address)
    if (url.protocol === 'https:' && !url.port && (address === url.origin || address === url.origin + '/')) return url.origin
  } catch { /* Invalid or incomplete URL. */ }
}

// Match the backend's IPv4 LAN targets, not the broader legacy VPN exception.
function lanAddresses(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 8 && new Set(value).size === value.length && value.every(address => {
    if (typeof address !== 'string') return false
    const match = /^([\d.]+):([1-9]\d{0,4})$/.exec(address)
    return match && Number(match[2]) <= 65535 && isLocalDeviceAddress(match[1]!)
      && /^(10\.|172\.|192\.|127\.0\.0\.1$)/.test(match[1]!)
  })
}

export const irohPrefix = 'shadow-child:v2:'

// Never return the admission ticket as a display field. Only the complete envelope goes to IPC.
export function decodeIrohInvitation(text: string) {
  const invalid = new Error('Invalid Iroh invitation')
  const encoded = text.slice(irohPrefix.length)
  const bytes = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'))
  if (btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') !== encoded) throw invalid
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, c => c.charCodeAt(0))))
  if (!record(value) || value.version !== 2 || Object.keys(value).length !== 5) throw invalid
  const offer = parseDeviceInvitation({ ...value, version: 1 })
  const target = value.transport
  if (!record(target) || target.kind !== 'iroh' || !endpoint(target.endpointId)
    || Object.keys(target).some(k => !['kind', 'endpointId', 'addresses', 'relayUrl', 'admissionTicket'].includes(k))) throw invalid
  const addresses = target.addresses === undefined ? [] : target.addresses
  if (!lanAddresses(addresses)) throw invalid
  const relayUrl = relayOrigin(target.relayUrl)
  if (target.relayUrl !== undefined || target.admissionTicket !== undefined) {
    if (!relayUrl || typeof target.admissionTicket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(target.admissionTicket)) throw invalid
  } else if (!addresses.length) throw invalid
  return { ...offer, version: 2 as const, endpoint: `iroh://${target.endpointId}`, relayUrl }
}

export interface IrohStatus {
  enabled: boolean
  state: 'disabled' | 'starting' | 'listening' | 'error'
  endpointId?: string
  addresses: string[]
  relayUrl?: string
  relayState: 'disabled' | 'connecting' | 'online' | 'error'
  peers: Record<string, { path: 'direct' | 'relay' | 'connecting'; rttMs?: number }>
}

export interface IrohSettings { enabled: boolean; relayUrl?: string | null; adminToken?: string }

export function parseIrohStatus(value: unknown): IrohStatus {
  if (!record(value) || typeof value.enabled !== 'boolean'
    || (value.state !== 'disabled' && value.state !== 'starting' && value.state !== 'listening' && value.state !== 'error')
    || (value.relayState !== 'disabled' && value.relayState !== 'connecting' && value.relayState !== 'online' && value.relayState !== 'error')
    || (value.endpointId !== undefined && !endpoint(value.endpointId)) || !lanAddresses(value.addresses)
    || (value.relayUrl !== undefined && !relayOrigin(value.relayUrl)) || !record(value.peers)
    || !Object.values(value.peers).every(peer => record(peer) && ['direct', 'relay', 'connecting'].some(path => peer.path === path)
      && (peer.rttMs === undefined || (typeof peer.rttMs === 'number' && Number.isFinite(peer.rttMs) && peer.rttMs >= 0)))) {
    throw new Error(t('Invalid encrypted connection status. Refresh and check Main.'))
  }
  return { enabled: value.enabled, state: value.state, endpointId: value.endpointId as string | undefined,
    addresses: value.addresses, relayUrl: relayOrigin(value.relayUrl), relayState: value.relayState, peers: value.peers as IrohStatus['peers'] }
}
