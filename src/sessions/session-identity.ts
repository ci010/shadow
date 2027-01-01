import { newPhysicalSessionId } from '../utils/paths.ts'
import type { SessionState } from './session-store.ts'

export class SessionIdentityError extends Error {
  constructor(message: string) { super(message); this.name = 'SessionIdentityError' }
}

export function parsePhysicalIdVersion(value: unknown): 2 | undefined {
  if (value === undefined || value === 2) return value
  throw new SessionIdentityError('Invalid session physical ID version')
}

export function physicalSessionId(state: Pick<SessionState, 'sessionId' | 'segmentIndex' | 'physicalIdVersion'>, index = state.segmentIndex): string {
  return newPhysicalSessionId(state.sessionId, index, parsePhysicalIdVersion(state.physicalIdVersion) ?? 1)
}

/** The trailing index is a lookup hint only. Verify the complete generated ID,
 * including its version and logical identity, before reading the segment. */
export function ownsPhysicalSegment(state: SessionState, physicalId: string): boolean {
  const index = Number(physicalId.slice(physicalId.lastIndexOf('-') + 1))
  return Number.isSafeInteger(index) && index >= 0 && index <= state.segmentIndex && physicalSessionId(state, index) === physicalId
}

export function hasTruncatedLegacyHistory(state: Pick<SessionState, 'sessionId' | 'physicalIdVersion'>): boolean {
  return parsePhysicalIdVersion(state.physicalIdVersion) !== 2
    && state.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').length > 48
}
