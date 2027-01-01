import { providerFailureKinds, type ProviderFailureKind } from '../providers/failure-contract.ts'

export interface SessionRecovery {
  id: string
  reason: 'stopped' | 'interrupted' | 'failed'
  /** Audience of the unfinished turn; absent on older recoveries. */
  userInvolved?: boolean
  /** Unfinished persisted calls; continuing may replay tools without durable reconciliation. */
  pendingToolCalls?: number
  providerFailure?: ProviderFailureKind
}

export function parseSessionRecovery(value: unknown): SessionRecovery | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id
    || !('reason' in value) || (value.reason !== 'stopped' && value.reason !== 'interrupted' && value.reason !== 'failed')) {
    throw new TypeError('Invalid session recovery metadata')
  }
  const userInvolved = 'userInvolved' in value ? value.userInvolved : undefined
  if ('userInvolved' in value && typeof userInvolved !== 'boolean') {
    throw new TypeError('Invalid session recovery metadata')
  }
  const pendingToolCalls = 'pendingToolCalls' in value ? value.pendingToolCalls : undefined
  if (pendingToolCalls !== undefined && (typeof pendingToolCalls !== 'number'
    || !Number.isSafeInteger(pendingToolCalls) || pendingToolCalls < 0)) throw new TypeError('Invalid session recovery metadata')
  const providerFailure = 'providerFailure' in value ? value.providerFailure : undefined
  if (providerFailure !== undefined && !providerFailureKinds.some(kind => kind === providerFailure)) {
    throw new TypeError('Invalid session recovery provider failure')
  }
  return { id: value.id, reason: value.reason,
    ...(providerFailure !== undefined ? { providerFailure: providerFailure as ProviderFailureKind } : {}),
    ...(typeof userInvolved === 'boolean' ? { userInvolved } : {}),
    ...(typeof pendingToolCalls === 'number' ? { pendingToolCalls } : {}) }
}
