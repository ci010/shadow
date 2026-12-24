import { t } from './i18n.ts'
import { parseDeviceInvitation, type DeviceInvitation } from './components/device-administration.ts'

const prefix = 'shadow-child:v1:'
const invalid = () => new Error(t('Invalid Child invitation. Copy the complete invitation from Main > Nodes.'))

export type ChildInvitationMember = { kind: 'new' } | { kind: 'existing'; user: string }

export function isPairingUsername(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
}

function parseMember(value: unknown): ChildInvitationMember {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'kind' in value) {
    if (value.kind === 'new' && Object.keys(value).length === 1) return { kind: 'new' }
    if (value.kind === 'existing' && Object.keys(value).length === 2 && 'user' in value && isPairingUsername(value.user)) {
      return { kind: 'existing', user: value.user }
    }
  }
  throw invalid()
}

export interface ChildInvitation extends DeviceInvitation {
  member?: ChildInvitationMember
  endpoint: string
}

function validate(value: unknown): ChildInvitation {
  if (!value || typeof value !== 'object' || !('endpoint' in value) || typeof value.endpoint !== 'string') throw invalid()
  const invitation = parseDeviceInvitation(value)
  const endpoint = new URL(value.endpoint)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw invalid()
  return { ...invitation, endpoint: endpoint.origin, ...('member' in value ? { member: parseMember(value.member) } : {}) }
}

export function encodeChildInvitation(endpoint: string, invitation: DeviceInvitation, member?: ChildInvitationMember): string {
  return prefix + btoa(JSON.stringify(validate({ ...invitation, endpoint, ...(member === undefined ? {} : { member }) })))
}

export function decodeChildInvitation(text: string, now = Date.now()): ChildInvitation {
  let invitation: ChildInvitation
  try {
    const input = text.trim()
    if (input.length > 4096 || !input.startsWith(prefix)) throw invalid()
    invitation = validate(JSON.parse(atob(input.slice(prefix.length))))
  } catch {
    throw invalid()
  }
  if (Date.parse(invitation.expiresAt) <= now) {
    throw new Error(t('This invitation has expired. Create and copy a new invitation on Main.'))
  }
  return invitation
}
