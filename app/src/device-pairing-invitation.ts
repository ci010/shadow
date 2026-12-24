import { decodeIrohInvitation, irohPrefix } from './iroh-device.ts'
import { t } from './i18n.ts'
import { parseDeviceInvitation, type DeviceInvitation } from './components/device-administration.ts'

const prefix = 'shadow-child:v1:'
const invalid = () => new Error(t('Invalid Child invitation. Ask the sender for the complete invitation.'))

export interface ChildInvitation extends DeviceInvitation {
  endpoint: string
}

function validate(value: unknown): ChildInvitation {
  if (!value || typeof value !== 'object' || !('endpoint' in value) || typeof value.endpoint !== 'string') throw invalid()
  // v1 is device-only. Never drop embedded legacy invitation metadata.
  if (Object.keys(value).some(key => !['version', 'offerId', 'pin', 'expiresAt', 'endpoint'].includes(key))) throw invalid()
  const invitation = parseDeviceInvitation(value)
  const endpoint = new URL(value.endpoint)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw invalid()
  return { ...invitation, endpoint: endpoint.origin }
}

export function encodeChildInvitation(endpoint: string, invitation: DeviceInvitation): string {
  return prefix + btoa(JSON.stringify(validate({ ...invitation, endpoint })))
}

export function decodeChildInvitation(text: string, now = Date.now()) {
  let invitation: ChildInvitation | ReturnType<typeof decodeIrohInvitation>
  try {
    const input = text.trim()
    if (input.length > 4096) throw invalid()
    if (input.startsWith(irohPrefix)) invitation = decodeIrohInvitation(input)
    else if (input.startsWith(prefix)) invitation = validate(JSON.parse(atob(input.slice(prefix.length))))
    else throw invalid()
  } catch {
    throw invalid()
  }
  if (Date.parse(invitation.expiresAt) <= now) {
    throw new Error(t('This invitation has expired. Ask the sender for a new invitation.'))
  }
  return invitation
}
