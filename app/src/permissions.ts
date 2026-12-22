import type { InjectionKey, Ref } from 'vue'
import type { Capability, PermissionAction, PermissionActivity, PermissionEntry, PermissionPrompt, PermissionResource, PermissionSnapshot, RetainedCopy } from '../../src/permissions/contract.ts'
import { apiUrl, hostBase } from './api-url.ts'
import { t } from './i18n.ts'

export type { PermissionPrompt, PermissionSnapshot, RetainedCopy }
export type PromptDecision = Extract<PermissionAction, { action: 'resolve' }>['decision']
export const permissionRevisionKey: InjectionKey<Ref<number>> = Symbol('permission-revision')

const capabilities = {
  'browser.managed-profile': () => ({ name: t('Use a browser profile copy'), detail: t('Shadow can copy profile data and use signed-in sites. The Project keeps the copy until you delete it.') }),
  'browser.live-attach': () => ({ name: t('Control a running browser'), detail: t('Shadow can read and change open pages and act as you on signed-in sites in this live browser.') }),
  'browser.profile-migration': () => ({ name: t('Transfer a browser profile'), detail: t('Shadow can send profile data to the target device and keep a copy there. This may include signed-in sessions.') }),
  'browser.cdp-export': () => ({ name: t('Export browser cookies'), detail: t('Shadow can read cookies through browser debugging and transfer them to the target device. Cookies can give access to your accounts.') }),
  'desktop.control': () => ({ name: t('Control the desktop'), detail: t('Shadow can see the screen, click and type in apps. Private information may be visible.') }),
  'clipboard.read': () => ({ name: t('Read the clipboard'), detail: t('Shadow can read what you copied, including private text or passwords.') }),
} satisfies Record<Capability, () => { name: string; detail: string }>

export function describePermission(capability: Capability) { return capabilities[capability]() }

export function activityLabel(action: string) {
  switch (action) {
    case 'allow': return t('Allowed')
    case 'once': return t('Allowed once')
    case 'block': return t('Blocked')
    case 'ask': return t('Ask')
    case 'dismiss': return t('Dismissed')
    case 'reset': return t('Reset')
    case 'expired': return t('Expired')
    case 'failed': return t('Failed')
    case 'cancelled': return t('Cancelled')
    case 'closed': return t('Closed')
    default: return t('Unknown')
  }
}

function text(value: unknown): value is string { return typeof value === 'string' && !!value.trim() }
function timestamp(value: unknown) { return text(value) && Number.isFinite(Date.parse(value)) }
function resource(item: PermissionResource) {
  return item && Object.hasOwn(capabilities, item.capability) && text(item.capability) && text(item.deviceId)
    && text(item.resourceId) && text(item.label) && (item.projectId === undefined || text(item.projectId))
}
function pending(value: unknown): PermissionPrompt[] {
  const prompts = (value as Partial<PermissionSnapshot> | null)?.pending
  if (!Array.isArray(prompts) || !prompts.every(item => resource(item) && text(item.id) && text(item.requestedBy) && timestamp(item.expiresAt))) {
    throw new Error('invalid_permission_prompt')
  }
  return prompts
}
function snapshot(value: unknown): PermissionSnapshot {
  const prompts = pending(value)
  const { entries, activity } = value as PermissionSnapshot
  if (!Array.isArray(entries) || !entries.every((item: PermissionEntry) => resource(item) && text(item.key)
    && ['allow', 'ask', 'block'].includes(item.decision) && (item.lastUsedAt === undefined || timestamp(item.lastUsedAt)))
    || !Array.isArray(activity) || !activity.every((item: PermissionActivity) => item && timestamp(item.at) && text(item.action)
      && text(item.deviceId) && text(item.label) && text(item.capability) && Object.hasOwn(capabilities, item.capability))) {
    throw new Error('invalid_permission_snapshot')
  }
  return { entries, activity, pending: prompts }
}
function copies(value: unknown): RetainedCopy[] {
  const list = (value as { copies?: RetainedCopy[] } | null)?.copies
  if (!Array.isArray(list) || !list.every(item => item && text(item.id) && text(item.label) && text(item.projectId)
    && timestamp(item.createdAt) && typeof item.active === 'boolean')) throw new Error('invalid_permission_copies')
  return list
}

// Only the owner transport authenticates these calls. Never target a device URL from a prompt.
export function createPermissionClient(base: string, signal: AbortSignal, request: typeof fetch = fetch) {
  async function send(path: '' | '/pending' | '/copies', body?: PermissionAction | { id: string }): Promise<unknown> {
    if (typeof window !== 'undefined' && window.top !== window.self) throw new Error('owner_window_required')
    const response = await request(apiUrl(hostBase(base), `/api/permissions${path}`), {
      method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    if (!response.ok) throw new Error('permission_request_failed')
    return response.json()
  }
  return {
    pending: () => send('/pending').then(pending),
    snapshot: (action?: PermissionAction) => send('', action).then(snapshot),
    copies: () => send('/copies').then(copies),
    async remove(copy: RetainedCopy) {
      if (copy.active !== false || !text(copy.id)) throw new Error('copy_unavailable')
      return copies(await send('/copies', { id: copy.id }))
    },
  }
}
